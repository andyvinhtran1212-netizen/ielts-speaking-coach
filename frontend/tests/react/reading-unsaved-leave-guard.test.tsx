// LISTENING-UNSAVED-LEAVE-GUARD-1 (D-330, backlog 301, Reading part): the normal
// Reading surface asks before leaving while answers are unsaved, never after
// the attempt is finished, and never in admin preview or the exam room.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { navigationGuardBlocks } from '@/lib/navigation-guard';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
// The exam-room shell owns its own leave prompt; a stub keeps it out so only
// this page's guard can answer.
vi.mock('@/components/exam-room/exam-room-shell', () => ({
  ExamRoomShell: (props: any) => (
    <div>
      <button onClick={() => props.tabGuard?.onWriteRightChange(true)}>regain</button>
      {props.layout.left}{props.layout.right}
    </div>
  ),
}));
const guardRequests = vi.hoisted(() => [] as boolean[]);
vi.mock('@/lib/use-unsaved-answers-leave-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-unsaved-answers-leave-guard')>();
  return {
    useUnsavedAnswersLeaveGuard: (active: boolean) => {
      guardRequests.push(active);
      actual.useUnsavedAnswersLeaveGuard(active);
    },
  };
});

const test = {
  test_id: 'test-1',
  title: 'Reading Test 1',
  time_limit_minutes: 60,
  total_questions: 2,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage text' }],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' },
    { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'Question 2' },
  ],
};
const boot = {
  test,
  in_progress: { attempt_id: 'attempt-1', started_at: new Date(Date.now() - 60_000).toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next' },
};

type Deferred = { resolve(value?: unknown): void; reject(error: unknown): void };
let saves: Deferred[];
let api: any;

function setUp(examRoom: boolean, url = '/reading/exam/session?test_id=test-1') {
  Object.assign(window, {
    renderMarkdown: (text: string) => `<p>${text}</p>`,
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: examRoom ? ['reading'] : [] },
  });
  window.history.replaceState(null, '', url);
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  saves = [];
  guardRequests.length = 0;
  api = {
    get: vi.fn(async () => test),
    getWith: vi.fn(async (url: string) => (url.includes('/boot') ? boot : {})),
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return { attempt_id: 'attempt-1', score: 0, max_score: 2, per_question: [] };
    }),
    // Every answer save waits until the test settles it.
    patchWith: vi.fn(() => new Promise((resolve, reject) => { saves.push({ resolve, reject }); })),
  };
  Object.assign(window, { api });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await act(async () => { await Promise.resolve(); });
}

async function typeAndSave(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  await settle();
}

function beforeUnloadBlocked() {
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('LISTENING-UNSAVED-LEAVE-GUARD-1 Reading normal surface', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); setUp(false); });

  it('asks while a save failed and stops once every answer is acknowledged', async () => {
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const [input] = await screen.findAllByRole('textbox');
    expect(navigationGuardBlocks()).toBe(false);

    await typeAndSave(input, 'alpha');
    expect(saves).toHaveLength(1);
    expect(navigationGuardBlocks()).toBe(true);

    await act(async () => { saves[0].reject(Object.assign(new Error('HTTP 400'), { status: 400 })); });
    await settle();
    expect(screen.getAllByRole('button', { name: /retry/i }).length).toBeGreaterThan(0);
    expect(beforeUnloadBlocked()).toBe(true);
    expect(navigationGuardBlocks()).toBe(true);

    fireEvent.click(screen.getAllByRole('button', { name: /retry/i })[0]);
    await settle();
    await act(async () => { saves.at(-1)!.resolve({ attempt_id: 'attempt-1', q_num: 1 }); });
    await settle();
    expect(beforeUnloadBlocked()).toBe(false);
    expect(navigationGuardBlocks()).toBe(false);
  });

  it('stops asking once the attempt is submitted and the result shows', async () => {
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const [input] = await screen.findAllByRole('textbox');
    await typeAndSave(input, 'alpha');
    await act(async () => { saves[0].reject(Object.assign(new Error('HTTP 400'), { status: 400 })); });
    await settle();
    expect(navigationGuardBlocks()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answers' }));
    await settle();
    // The submit flushes the failed answer once more; that last save fails too.
    for (const save of saves.slice(1)) await act(async () => { save.reject(Object.assign(new Error('HTTP 400'), { status: 400 })); });
    await waitFor(() => expect(api.postWith.mock.calls.some(([url]: [string]) => url.endsWith('/submit'))).toBe(true));
    await settle(16);
    expect(beforeUnloadBlocked()).toBe(false);
    expect(navigationGuardBlocks()).toBe(false);
  });

  it('removes the guard when the page unmounts', async () => {
    const view = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const [input] = await screen.findAllByRole('textbox');
    await typeAndSave(input, 'alpha');
    expect(navigationGuardBlocks()).toBe(true);
    view.unmount();
    expect(navigationGuardBlocks()).toBe(false);
  });
});

describe('LISTENING-UNSAVED-LEAVE-GUARD-1 Reading without the page guard', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });

  it('admin preview never adds a guard', async () => {
    setUp(false, '/reading/exam/session?test_id=test-1&admin_preview=1');
    render(<ReadingExamSession />);
    const [input] = await screen.findAllByRole('textbox');
    await typeAndSave(input, 'alpha');
    expect(guardRequests.length).toBeGreaterThan(0);
    expect(guardRequests.every((active) => active === false)).toBe(true);
    expect(navigationGuardBlocks()).toBe(false);
  });

  it('the exam room leaves the prompt to its shell and adds no page guard', async () => {
    setUp(true);
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'regain' }));
    await typeAndSave(screen.getByLabelText('Answer 1'), 'Jones');
    expect(saves.length).toBeGreaterThan(0);
    expect(guardRequests.every((active) => active === false)).toBe(true);
    expect(navigationGuardBlocks()).toBe(false);
  });
});
