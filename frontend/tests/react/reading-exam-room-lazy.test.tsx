// EXAMREAD-0067 H49.2 (FR-016 sealed screen) and H49.5 (the room loads on first use).
// The flag-off case runs first: once any later case loads the room module it stays loaded in this file.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

const probe = vi.hoisted(() => ({ roomModuleEvaluated: false }));
vi.mock('@/app/(authed-reading-player)/reading/exam/session/reading-exam-room', async (importOriginal) => {
  probe.roomModuleEvaluated = true;
  return importOriginal();
});
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// next/font does not run under jsdom; the room puts this class on its .av2-root.
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));

const SEALED = 'Reading answers collected. Waiting for the next section…';
const test = () => ({
  test_id: 'test-1', title: 'Cambridge 19 Test 3', time_limit_minutes: 60, total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body one' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who wrote it?' }],
});
const attempt = (extra: Record<string, unknown> = {}) => ({
  attempt_id: 'attempt-1', started_at: new Date(Date.now() - 60_000).toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next', ...extra,
});

let postWith: ReturnType<typeof vi.fn>;
function setup({ flag = true, sealedReply = false, inProgress = attempt() }: { flag?: boolean; sealedReply?: boolean; inProgress?: unknown }) {
  Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flag ? ['reading'] : [] } });
  postWith = vi.fn(async (url: string) => {
    if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (url.endsWith('/submit') && sealedReply) return { received: true, sealed: true };
    return { attempt_id: 'attempt-1' };
  });
  Object.assign(window, {
    api: {
      get: vi.fn(),
      getWith: vi.fn(async (url: string) => (url.includes('/boot') ? { test: test(), in_progress: inProgress } : {})),
      postWith,
      patchWith: vi.fn(async () => ({ attempt_id: 'attempt-1' })),
    },
  });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => {
  Object.assign(window, {
    renderMarkdown: (text: string) => `<p>${text}</p>`,
    MockHook: { isSealedResponse: (reply: { sealed?: boolean } | null) => reply?.sealed === true, showSealedAndReturn: vi.fn() },
  });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  delete (window as unknown as Record<string, unknown>).MockHook;
});

describe('H49.5: the room loads on first use', () => {
  it('flag off: the legacy page shows and the room module is never loaded', async () => {
    setup({ flag: false });
    const { container } = render(<ReadingExamSession />);
    await screen.findByRole('button', { name: 'Start a new attempt' });
    expect(container.querySelector('[data-exam-room-surface]')).toBeNull();
    expect(container.querySelector('[data-legacy-room-root]')).toBeNull();
    expect(probe.roomModuleEvaluated).toBe(false);
  });

  it('flag on: the room loads, inside the legacy room root with the av2 font class', async () => {
    setup({});
    const { container } = render(<ReadingExamSession />);
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeTruthy();
    await waitFor(() => expect(probe.roomModuleEvaluated).toBe(true));
    expect(container.querySelector('[data-exam-room-surface]')?.closest('.av2-root.av2-font-test[data-legacy-room-root]')).not.toBeNull();
  });
});

describe('H49.2 FR-016: the sealed screen keeps its words', () => {
  const overdue = () => attempt({ started_at: new Date(Date.now() - 2 * 3600_000).toISOString() });

  it('a sealed submit receipt (confidence step, sealed mock) shows the words of the legacy page, not "Đang tải bài thi…"', async () => {
    setup({ sealedReply: true, inProgress: overdue() });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(SEALED)).toBeTruthy();
    expect(screen.queryByText('Đang tải bài thi…')).toBeNull();
    expect(screen.queryByRole('button', { name: /Submit|Exit/ })).toBeNull();
  });
});
