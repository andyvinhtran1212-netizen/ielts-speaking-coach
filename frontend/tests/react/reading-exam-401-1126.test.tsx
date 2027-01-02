import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const EXPIRED_SUBMIT_COPY = 'Phiên đăng nhập đã hết hạn, nội dung chưa được lưu. Đăng nhập lại rồi mở tiếp bài.';
const GENERIC_SUBMIT_COPY = 'Không thể nộp bài. Kiểm tra kết nối và thử lại.';

const testFixture = () => ({
  test_id: 'test-1',
  title: 'Reading 1126',
  time_limit_minutes: 60,
  total_questions: 2,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Body 1' }],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question one?' },
    { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'Question two?' },
  ],
});

const attemptFixture = (answers: Array<{ q_num: number; user_answer: string }> = []) => ({
  attempt_id: 'attempt-1',
  started_at: new Date(Date.now() - 60_000).toISOString(),
  time_limit_minutes: 60,
  answers,
  renderer_affinity: 'next',
});

beforeEach(() => {
  Object.assign(window, {
    renderMarkdown: (text: string) => `<p>${text}</p>`,
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: [] },
  });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&from=full');
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  delete (window as unknown as Record<string, unknown>).api;
});

function setupLegacyApi(submitImpl: () => Promise<unknown>, savedOnServer: Map<number, string> = new Map()) {
  const api = {
    get: vi.fn(async () => ({})),
    getWith: vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        const answers = [...savedOnServer.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer }));
        return { test: testFixture(), in_progress: attemptFixture(answers) };
      }
      if (url.includes('/result')) throw Object.assign(new Error('not submitted'), { status: 404 });
      return {};
    }),
    patchWith: vi.fn(async (_url: string, body: { q_num: number; user_answer: string }) => {
      savedOnServer.set(body.q_num, body.user_answer);
      return { attempt_id: 'attempt-1', q_num: body.q_num };
    }),
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/submit')) return submitImpl();
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return attemptFixture([...savedOnServer.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })));
    }),
  };
  Object.assign(window, { api });
  return api;
}

describe('1126 PR 2 (17:16 supplement) — legacy Reading exam submit 401 vs other errors', () => {
  it('shows expired-session copy on 401 and keeps two typed answers intact on resume', async () => {
    const serverAnswers = new Map<number, string>();
    setupLegacyApi(async () => {
      throw Object.assign(new Error('Phiên đăng nhập đã hết hạn, nội dung chưa được lưu.'), { status: 401 });
    }, serverAnswers);

    const { unmount } = render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: /Continue|Resume/i }));

    const inputs = await screen.findAllByRole('textbox');
    fireEvent.change(inputs[0], { target: { value: 'Answer One' } });
    fireEvent.change(inputs[1], { target: { value: 'Answer Two' } });
    fireEvent.blur(inputs[0]);
    fireEvent.blur(inputs[1]);

    await waitFor(() => {
      expect(serverAnswers.get(1)).toBe('Answer One');
      expect(serverAnswers.get(2)).toBe('Answer Two');
    });

    fireEvent.click(screen.getByRole('button', { name: /^Submit$/i }));
    const confirmBtn = await screen.findByRole('button', { name: /^Submit answers$/i });
    fireEvent.click(confirmBtn);

    expect(await screen.findByText(EXPIRED_SUBMIT_COPY)).toBeTruthy();
    expect(screen.queryByText(GENERIC_SUBMIT_COPY)).toBeNull();

    // Simulate re-login and reopening via Resume.
    unmount();
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: /Continue|Resume/i }));
    const resumed = await screen.findAllByRole('textbox') as HTMLInputElement[];
    expect(resumed[0].value).toBe('Answer One');
    expect(resumed[1].value).toBe('Answer Two');
  });

  it('keeps the generic connection-retry message for non-401 submit failures', async () => {
    setupLegacyApi(async () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    });

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: /Continue|Resume/i }));
    await screen.findAllByRole('textbox');

    fireEvent.click(screen.getByRole('button', { name: /^Submit$/i }));
    const confirmBtn = await screen.findByRole('button', { name: /^Submit answers$/i });
    fireEvent.click(confirmBtn);

    expect(await screen.findByText(GENERIC_SUBMIT_COPY)).toBeTruthy();
    expect(screen.queryByText(EXPIRED_SUBMIT_COPY)).toBeNull();
  });
});
