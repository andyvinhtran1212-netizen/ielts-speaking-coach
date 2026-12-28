// Mục 1027 (PRACTICE-RUN-CLOSED-ATTEMPT-1): the attempt behind an open page is over (past its 24 hours, submitted
// or replaced in another tab). Both trees must say so and offer a way on instead of asking to try again forever.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningPracticeRun } from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';
import { PracticeRunV2 } from '@/components/learner/listening-session/practice-run-v2';

const TEST = '11111111-1111-4111-8111-111111111100';
const auth = vi.hoisted(() => ({ user: { id: 'learner-1' } }));

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: auth.user }) }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(`id=${TEST}`), usePathname: () => '/listening/practice-run',
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {} }),
}));

type Body = { q_num: number; user_answer?: string; reveal?: boolean };
type Server = {
  open: string | null; openAnswers: { q_num: number; user_answer: string }[];
  check: (body: Body) => unknown; submit: () => unknown; read: () => unknown; posts: string[]; checks: Body[]; reads: number;
};

const refused = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const checked = (body: Body, correct = true) => ({
  q_num: body.q_num, correct, canonical_correct: correct, recorded: true, answered_before: false, audio_window: { start: 3, end: 8 },
});
const attempt = (status: string, extra: object = {}) => ({ attempt_id: 'attempt-1', status, ...extra });
const submitted = () => attempt('submitted', {
  score: 1, grading_details: [1, 2].map((q) => ({ q_num: q, correct: q === 1, expected: `key ${q}`, user_answer: 'x' })),
});

let server: Server;
beforeEach(() => {
  auth.user = { id: 'learner-1' };
  server = {
    open: 'attempt-1', openAnswers: [], check: (body) => checked(body), submit: () => { throw refused(410); },
    read: () => attempt('in_progress'), posts: [], checks: [], reads: 0,
  };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        if (path === `/api/listening/tests/${TEST}`) {
          return {
            id: TEST, test_id: 'P', test_type: 'practice', title: 'Bài giả', audio_url: 'https://audio.test/p.mp3', audio_duration_seconds: 30,
            sections: [{ section_num: 1, exercises: [{ payload: { instruction: 'i', questions: [{ q_num: 1, prompt: 'one' }, { q_num: 2, prompt: 'two' }] } }] }],
          };
        }
        if (path.endsWith('/practice-windows')) return { test_id: TEST, windows: { 1: { start: 3, end: 8 }, 2: { start: 9, end: 14 } } };
        if (path.endsWith('/attempts/in-progress')) {
          return { attempt: server.open ? { attempt_id: server.open, started_at: '2026-12-25T00:00:00Z', answers: server.openAnswers } : null };
        }
        if (path.includes('/tests/attempts/')) { server.reads += 1; return server.read(); }
        return {};
      }),
      postWith: vi.fn(async (path: string, body: Body) => {
        server.posts.push(path.split('/').slice(-2).join('/'));
        if (path.endsWith('/check')) { server.checks.push(body); return server.check(body); }
        if (path.endsWith('/submit')) return server.submit();
        server.open = 'attempt-9';
        return { attempt_id: 'attempt-9', status: 'in_progress' };
      }),
    },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });

const starts = () => server.posts.filter((path) => path.endsWith('/attempts')).length;
const button = (name: RegExp) => screen.findByRole('button', { name });
const press = async (name: RegExp) => {
  const target = await button(name) as HTMLButtonElement;
  await waitFor(() => expect(target.disabled).toBe(false));
  fireEvent.click(target);
};

const TREES = [
  {
    name: 'old page', Page: ListeningPracticeRun, box: (n: number) => `Câu trả lời câu ${n}`,
    again: /^Thử chấm lại/, revealAgain: /^Thử lấy đáp án lại/, resubmit: /^Nộp lại/, notSubmitted: 'Bài vẫn chưa được nộp',
    score: () => screen.findByText('1 / 2'),
  },
  {
    name: 'new page', Page: PracticeRunV2, box: (n: number) => new RegExp(`^${n}\\. `),
    again: /^Chấm lại/, revealAgain: /^Lấy đáp án lại/, resubmit: /^Nộp lại/, notSubmitted: 'Bài chưa được nộp.',
    score: () => screen.findByText('Đúng 1 trên 2 câu ngay lần đầu'),
  },
];

describe.each(TREES)('practice run whose attempt is over: $name', ({ Page, box, again, revealAgain, resubmit, notSubmitted, score }) => {
  const answer = async (n: number, value: string) => {
    const input = await screen.findByLabelText(box(n)) as HTMLInputElement;
    await waitFor(() => expect(input.disabled || input.readOnly).toBe(false));
    fireEvent.change(input, { target: { value } });
    await press(/^Kiểm tra$/);
  };
  const toLast = async () => { await answer(1, 'a'); await press(/^Câu tiếp theo/); await answer(2, 'b'); };
  const missTwice = async () => { await answer(1, 'a'); await screen.findByText('Chưa đúng.'); await answer(1, 'b'); };

  it('410 on a check: says the attempt is closed, and one press starts exactly one new attempt', async () => {
    server.check = () => { throw refused(410); };
    render(<Page />);
    await answer(1, 'a');
    await screen.findByText(/^Lượt luyện này đã đóng/);
    screen.getByText(/Lượt luyện chỉ mở trong 24 giờ/);
    expect(screen.queryByRole('button', { name: again })).toBeNull();
    expect(server.reads).toBe(0);
    expect(starts()).toBe(0);
    server.open = null;
    server.check = (body) => checked(body);
    await press(/^Làm lượt mới$/);
    await answer(1, 'a');
    await button(/^Câu tiếp theo/);
    expect(starts()).toBe(1);
    expect(server.posts.at(-1)).toBe('attempt-9/check');
  });

  it('410 on a reveal closes the attempt too', async () => {
    server.check = (body) => { if (body.reveal) throw refused(410); return checked(body, false); };
    render(<Page />);
    await missTwice();
    await press(/^Xem đáp án$/);
    await button(/^Làm lượt mới$/);
  });

  it('422 because another tab submitted: shows the real score and says so, and "Làm lại" drops the line', async () => {
    server.check = () => { throw refused(422); };
    server.read = submitted;
    render(<Page />);
    await answer(1, 'a');
    await score();
    screen.getByText('Bài này đã được nộp ở một thẻ khác.');
    server.open = null;
    server.check = (body) => checked(body);
    server.submit = () => ({ attempt_id: 'attempt-9', score: 1, max_score: 2, per_question: [1, 2].map((q) => ({ q_num: q, correct: q === 1, expected: 'k', user_answer: 'x' })) });
    await press(/^Làm lại$/);
    await toLast();
    await press(/^Xem tổng kết/);
    await score();
    expect(screen.queryByText('Bài này đã được nộp ở một thẻ khác.')).toBeNull();
  });

  it('422 on an abandoned attempt: opens the attempt of the other tab without creating one', async () => {
    server.check = () => { throw refused(422); };
    server.read = () => attempt('abandoned');
    render(<Page />);
    await answer(1, 'a');
    await screen.findByText(/Bạn đã bắt đầu một lượt khác cho bài này/);
    server.open = 'attempt-2';
    server.openAnswers = [{ q_num: 1, user_answer: 'a' }];
    server.check = (body) => checked(body);
    await press(/^Mở lượt đang làm$/);
    await answer(2, 'b');
    await button(/^Xem tổng kết/);
    expect(starts()).toBe(0);
    expect(server.posts.at(-1)).toBe('attempt-2/check');
  });

  it('the attempt of the other tab ends before the press: says so and creates none until the learner asks', async () => {
    server.check = () => { throw refused(422); };
    server.read = () => attempt('abandoned');
    render(<Page />);
    await answer(1, 'a');
    await button(/^Mở lượt đang làm$/);
    server.open = null;
    await press(/^Mở lượt đang làm$/);
    await screen.findByText(/^Lượt kia đã nộp hoặc đã đóng/);
    expect(screen.queryByRole('button', { name: /^Mở lượt đang làm$/ })).toBeNull();
    expect(starts()).toBe(0);
    server.check = (body) => checked(body);
    await press(/^Làm lượt mới$/);
    await answer(1, 'a');
    await button(/^Câu tiếp theo/);
    expect(starts()).toBe(1);
    expect(server.posts.at(-1)).toBe('attempt-9/check');
  });

  it('409 while the attempt is still open keeps the answer and checks it again', async () => {
    let calls = 0;
    server.check = (body) => { calls += 1; if (calls === 1) throw refused(409); return checked(body); };
    render(<Page />);
    await answer(1, 'a');
    await press(again);
    await button(/^Câu tiếp theo/);
  });

  it('a lost connection keeps the exact first answer, gives no verdict and checks the same answer again', async () => {
    server.check = () => { throw new Error('offline'); };
    render(<Page />);
    await answer(1, 'a');
    await button(again);
    screen.getByText(/^Chưa nhận được kết quả chấm\./);
    expect(screen.queryByText('Chưa đúng.')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Câu tiếp theo/ })).toBeNull();
    server.check = (body) => checked(body);
    await press(again);
    await button(/^Câu tiếp theo/);
    expect(server.checks).toEqual([{ q_num: 1, user_answer: 'a' }, { q_num: 1, user_answer: 'a' }]);
    expect(server.reads).toBe(0);
  });

  it('a refusal whose attempt cannot be read keeps the old message', async () => {
    server.check = () => { throw refused(422); };
    server.read = () => { throw new Error('offline'); };
    render(<Page />);
    await answer(1, 'a');
    await button(again);
  });

  it('a refusal whose attempt read never answers gives the retry button back', async () => {
    server.check = () => { throw refused(422); };
    server.read = () => new Promise(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<Page />);
      await answer(1, 'a');
      await waitFor(() => expect(server.reads).toBe(1));
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      await waitFor(() => expect((screen.getByRole('button', { name: again }) as HTMLButtonElement).disabled).toBe(false));
    } finally { vi.useRealTimers(); }
  });

  it('422 on a reveal with the attempt still open gives the question back', async () => {
    server.check = (body) => { if (body.reveal) throw refused(422); return checked(body, false); };
    render(<Page />);
    await missTwice();
    await press(/^Xem đáp án$/);
    await screen.findByText('Chưa xem được đáp án câu này. Bạn trả lời lại rồi bấm Kiểm tra.');
    expect(screen.queryByRole('button', { name: revealAgain })).toBeNull();
    server.check = (body) => checked(body);
    await answer(1, 'c');
    await button(/^Câu tiếp theo/);
  });

  it('410 on the submit: closed, never "submit again"', async () => {
    render(<Page />);
    await toLast();
    await press(/^Xem tổng kết/);
    await button(/^Làm lượt mới$/);
    expect(screen.queryByText(notSubmitted)).toBeNull();
    expect(screen.queryByRole('button', { name: resubmit })).toBeNull();
  });

  it('410 on the submit when the attempt cannot be read back is closed as well', async () => {
    server.read = () => { throw new Error('offline'); };
    render(<Page />);
    await toLast();
    await press(/^Xem tổng kết/);
    await button(/^Làm lượt mới$/);
  });

  it('a submit refused on an abandoned attempt opens the other attempt', async () => {
    server.submit = () => { throw refused(422); };
    server.read = () => attempt('abandoned');
    render(<Page />);
    await toLast();
    await press(/^Xem tổng kết/);
    await button(/^Mở lượt đang làm$/);
  });

  it('a submit whose reply was lost shows the score without blaming another tab', async () => {
    server.submit = () => { throw new Error('offline'); };
    server.read = submitted;
    render(<Page />);
    await toLast();
    await press(/^Xem tổng kết/);
    await score();
    expect(screen.queryByText('Bài này đã được nộp ở một thẻ khác.')).toBeNull();
  });

  it('a submit with no reply and no way to read the attempt is never sent again by itself', async () => {
    server.submit = () => { throw new Error('offline'); };
    server.read = () => { throw new Error('offline'); };
    render(<Page />);
    await toLast();
    await press(/^Xem tổng kết/);
    await screen.findByText(/Hệ thống sẽ không tự gửi lại để tránh nộp hai lần/);
    expect(server.posts.filter((path) => path.endsWith('/submit'))).toHaveLength(1);
    expect(screen.queryByRole('button', { name: resubmit })).toBeNull();
  });

  it('a submit that failed on an open attempt still offers to submit again', async () => {
    server.submit = () => { throw refused(503); };
    render(<Page />);
    await toLast();
    await press(/^Xem tổng kết/);
    await screen.findByText(notSubmitted);
    await button(resubmit);
  });

  it('an attempt that closes while its saved answers are being restored is reported as closed', async () => {
    server.openAnswers = [{ q_num: 1, user_answer: 'a' }];
    server.check = () => { throw refused(410); };
    render(<Page />);
    await button(/^Làm lượt mới$/);
  });

  it('drops the late answer of the previous account', async () => {
    let answerRead: (value: unknown) => void = () => {};
    server.check = () => { throw refused(422); };
    server.read = () => new Promise((resolve) => { answerRead = resolve; });
    const view = render(<Page />);
    await answer(1, 'a');
    await waitFor(() => expect(server.reads).toBe(1));
    auth.user = { id: 'learner-2' };
    server.check = (body) => checked(body);
    view.rerender(<Page />);
    await answer(1, 'z');
    answerRead(submitted());
    await button(/^Câu tiếp theo/);
    expect(screen.queryByText('Bài này đã được nộp ở một thẻ khác.')).toBeNull();
  });
});
