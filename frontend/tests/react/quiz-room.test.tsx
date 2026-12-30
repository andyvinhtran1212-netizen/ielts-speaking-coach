// EXAMDRILL-0073 T001 (G08-T20): Quick Check in the practice room behind the
// 'drill' flag. Real QuizPlayer, engine and outbox; only transport, auth and
// navigation are synthetic.
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { QuizRoom, type QuizRoomProps } from '@/app/(authed-quiz-player)/quiz/quiz-room';
import { quizAreaModel } from '@/lib/quiz-player-model.mjs';
import { type ReviewVocabBankController, useReviewVocabBank } from '@/lib/use-review-vocab-bank';
import wire from '../fixtures/grammar-native-public-wire.json';

const scope = vi.hoisted(() => ({ params: new URLSearchParams(), user: { id: 'learner-a' } as { id: string } | null, status: 'signed-in' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const BANK_ID = 'vocab-bank-1';
const SESSION_ID = 'session-1';
function bankPayload() {
  const q = (qid: string, key: string, skill: string, answer: number) => ({ qid, item_key: key, input: 'choice', skill, prompt: `Meaning of ${key} (${skill})?`, options: ['first', 'second', 'third'], answer });
  return {
    bank: { id: BANK_ID, title: 'Từ vựng chủ đề Môi trường', skill_area: 'vocab', meta: { require_production_to_master: false } },
    questions: [q('q1', 'alpha', 'meaning', 0), q('q2', 'alpha', 'form', 0), q('q3', 'beta', 'meaning', 0), q('q4', 'beta', 'form', 0)],
    word_cards: {},
  };
}
const MASTERED = [
  { item_key: 'alpha', skills_passed: ['meaning', 'form'], credit_count: 2 },
  { item_key: 'beta', skills_passed: ['meaning', 'form'], credit_count: 2 },
];

let resume: unknown[];
let progress: ReturnType<typeof vi.fn>;
let reset: ReturnType<typeof vi.fn>;
let bankRead: ReturnType<typeof vi.fn>;
let location: { href: string; assign: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn>; pathname: string; search: string };

function setFlag(on: boolean) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: on ? ['drill'] : [] };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  scope.params = new URLSearchParams(`bank=${BANK_ID}`); scope.user = { id: 'learner-a' }; scope.status = 'signed-in';
  resume = [];
  setFlag(true);
  progress = vi.fn(async () => ({ ok: true }));
  reset = vi.fn(async () => ({ ok: true }));
  bankRead = vi.fn(async () => bankPayload());
  location = { href: 'https://app.invalid/quiz?bank=vocab-bank-1', assign: vi.fn(), replace: vi.fn(), pathname: '/quiz', search: `?bank=${BANK_ID}` };
  vi.stubGlobal('location', location);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  Object.assign(window, {
    getSupabase: () => ({ auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'synthetic-token', user: { id: scope.user?.id } } } }) } }),
    api: {
      base: 'https://synthetic.invalid',
      getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? resume : bankRead(url))),
      postWith: vi.fn(async (url: string, body: unknown) => {
        if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume };
        if (url.endsWith('/progress')) return progress(url, body);
        if (url.endsWith('/reset')) return reset(url);
        return {};
      }),
      patchWith: vi.fn(async (_url: string, body: Record<string, unknown> = {}) => ({ id: SESSION_ID, ended_by: body.ended_by ?? 'completed' })),
    },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).__AVER_RUNTIME_CONFIG__; });

async function answerShown() {
  const room = await screen.findByRole('button', { name: 'first' });
  fireEvent.click(room);
  await screen.findByRole('button', { name: 'Câu tiếp theo' });
}

describe('flag on: the practice room', () => {
  it('renders in the room with Thoát, the bank title and "Câu N" with the mastery count, no site bar', async () => {
    const view = render(<QuizPlayer />);
    await screen.findByText(/Meaning of/);
    const root = view.container.querySelector('[data-exam-room]')!;
    expect(root.getAttribute('data-surface')).toBe('drill');
    expect(root.getAttribute('data-mode')).toBe('practice');
    // CR #2597: the room sits in the av2 root with the font variables (LegacyRoomRoot).
    expect(root.closest('.av2-root.av2-font-test[data-legacy-room-root]')).not.toBeNull();
    expect(screen.getByRole('button', { name: /Thoát/ })).toBeTruthy();
    expect(screen.getByText('Từ vựng chủ đề Môi trường')).toBeTruthy();
    expect(screen.getByText(/Câu 1 · Đã thuộc 0\/2/)).toBeTruthy();
    expect(view.container.querySelector('aver-chrome')).toBeNull();
    expect(screen.queryByText(/trên \d/)).toBeNull();
  });

  it('answers with "Đúng." or "Sai.", locks the options, and "Câu tiếp theo" counts the next question', async () => {
    render(<QuizPlayer />);
    await answerShown();
    expect(screen.getByText(/^(Đúng|Sai)\.$/)).toBeTruthy();
    for (const option of ['first', 'second', 'third']) expect((screen.getByRole('button', { name: option }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /quay lại|câu trước/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp theo' }));
    await screen.findByText(/Câu 2 · Đã thuộc/);
  });

  it('on a phone the count is its own line, not the end of a title the bar cuts', async () => {
    vi.stubGlobal('innerWidth', 390);
    const view = render(<QuizPlayer />);
    await screen.findByText(/Meaning of/);
    expect(screen.getByText('Câu 1 · Đã thuộc 0/2').closest('header')).toBeNull();
    expect(view.container.querySelector('header')!.textContent).not.toContain('Câu 1');
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp theo' }));
    expect(await screen.findByText(/^Câu 2 · Đã thuộc/)).toBeTruthy();
  });

  it('says how a word gets counted, and the summary adds the earlier runs of this bank', async () => {
    resume = [{ item_key: 'alpha', skills_passed: [], correct_count: 2, wrong_count: 3 }];
    render(<QuizPlayer />);
    await screen.findByText(/Meaning of/);
    expect(screen.getByText('Trả lời đúng mỗi từ ở nhiều dạng câu để được tính là thuộc. Bài sẽ tự lặp lại từ bạn còn sai.')).toBeTruthy();
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'first' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo' }));
    }
    await screen.findByRole('heading', { name: 'Xong phiên' });
    expect(screen.getByText('Đúng 4 câu, sai 0 câu.')).toBeTruthy();
    expect(screen.getByText('Tính cả các lần trước trong bài này: đúng 6, sai 3.')).toBeTruthy();
  });

  it('asks before a reset in the page, Giữ tiến độ first, and only "Xoá và làm lại" calls reset', async () => {
    resume = MASTERED;
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    render(<QuizPlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Làm lại từ đầu' }));
    const box = await screen.findByRole('alertdialog');
    expect(within(box).getByText('Xoá tiến độ của bài này?')).toBeTruthy();
    expect(within(box).getByText('Toàn bộ tiến độ đã thuộc của bài này sẽ bị xoá và bạn làm lại từ đầu.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(box).getByRole('button', { name: 'Giữ tiến độ' })));
    fireEvent.click(within(box).getByRole('button', { name: 'Giữ tiến độ' }));
    expect(reset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại từ đầu' }));
    resume = [];
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Xoá và làm lại' }));
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    await screen.findByText(/Câu 1 · Đã thuộc 0\/2/);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('an answer still in the outbox guards reload and the bar never says saved (Codex P2)', async () => {
    render(<QuizPlayer />);
    await answerShown();
    expect(progress).not.toHaveBeenCalled();
    const reload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(reload);
    expect(reload.defaultPrevented).toBe(true);
    expect(screen.queryByText(/Đã lưu/)).toBeNull();
  });

  it('leaves at once when everything is saved: Thoát flushes the outbox first', async () => {
    render(<QuizPlayer />);
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/vocabulary/practice'));
    expect(progress).toHaveBeenCalledTimes(1);
    expect((progress.mock.calls[0][1] as { attempts: unknown[] }).attempts).toHaveLength(1);
    // FR-016: the room's events carry kind=quiz and no question, answer or word.
    const events = (window.api.postWith as any).mock.calls.filter(([url]: [string]) => url === '/api/analytics/events').map(([, body]: [string, any]) => body);
    expect(events).toContainEqual({ event_name: 'exam_room_exit_confirmed', event_data: { unsaved: 0, kind: 'quiz' } });
    expect(JSON.stringify(events)).not.toMatch(/Meaning of|alpha|beta|first|second/);
  });

  it('keeps the learner on the page with the unsaved count when the outbox cannot send', async () => {
    progress.mockImplementation(async () => { throw Object.assign(new Error('offline'), { status: 0 }); });
    render(<QuizPlayer />);
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp theo' }));
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    expect(await screen.findByText(/Còn 2 câu chưa lưu/)).toBeTruthy();
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('a 401 during the run shows the sign-in box instead of going to /login, and sends again once signed in', async () => {
    progress.mockImplementation(async () => { throw Object.assign(new Error('expired'), { status: 401 }); });
    render(<QuizPlayer />);
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    const box = (await screen.findByText('Phiên đăng nhập đã hết hạn')).closest('dialog')!;
    expect(location.href).not.toBe('/login');
    expect(location.replace).not.toHaveBeenCalled();
    // Answers are unsaved and there is no device copy: only "stay" (0066 amendment 2).
    expect(within(box).queryByRole('link', { name: 'Đăng nhập lại' })).toBeNull();
    const events = (window.api.postWith as any).mock.calls.filter(([url]: [string]) => url === '/api/analytics/events').map(([, body]: [string, any]) => body);
    expect(events).toContainEqual({ event_name: 'exam_room_session_expired', event_data: { surface: 'drill', kind: 'quiz' } });
    const failed = progress.mock.calls.length;
    progress.mockImplementation(async () => ({ ok: true }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.queryByText('Phiên đăng nhập đã hết hạn')).toBeNull());
    expect(progress).toHaveBeenCalledTimes(failed + 1);
    expect((progress.mock.calls[failed][1] as { attempts: unknown[] }).attempts).toHaveLength(1);
  });

  it('signed out mid-run keeps the run; the same account back resumes, nothing is reloaded', async () => {
    const view = render(<QuizPlayer />);
    await answerShown();
    scope.status = 'signed-out'; scope.user = null;
    view.rerender(<QuizPlayer />);
    await screen.findByText('Phiên đăng nhập đã hết hạn');
    expect(location.replace).not.toHaveBeenCalled();
    expect(screen.getByText(/Meaning of/)).toBeTruthy();
    scope.status = 'signed-in'; scope.user = { id: 'learner-a' };
    view.rerender(<QuizPlayer />);
    await waitFor(() => expect(screen.queryByText('Phiên đăng nhập đã hết hạn')).toBeNull());
    expect(bankRead).toHaveBeenCalledTimes(1);
  });

  it('a 401 before the run starts still goes to /login', async () => {
    bankRead.mockImplementation(async () => { throw Object.assign(new Error('expired'), { status: 401 }); });
    render(<QuizPlayer />);
    await waitFor(() => expect(location.href).toBe('/login'));
  });
});

// D-1593 / QUIZ-FINISH-STATUS-STUCK-1
describe('flag on: the bar when the last save of the run fails', () => {
  const bar = () => document.querySelector('[data-tone]')!.textContent;
  const down = async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); };
  const retryButtons = () => screen.queryAllByRole('button', { name: 'Thử lưu lại' });
  const result = () => screen.findByRole('heading', { name: 'Xong phiên' });
  async function answerAll() {
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'first' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo' }));
    }
  }

  it('a save past its deadline: "Chưa lưu được.", "Đang lưu…" while trying again, then saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      progress.mockImplementation(() => new Promise(() => {}));
      render(<QuizPlayer />);
      await answerAll();
      await waitFor(() => expect(bar()).toBe('Đang lưu…'));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await result();
      expect(bar()).toBe('Chưa lưu được.');
      expect(retryButtons()).toHaveLength(1);

      fireEvent.click(retryButtons()[0]);
      expect(bar()).toBe('Đang lưu…');
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(bar()).toBe('Chưa lưu được.');
      expect(retryButtons()).toHaveLength(1);

      progress.mockImplementation(async () => ({ ok: true }));
      fireEvent.click(retryButtons()[0]);
      await waitFor(() => expect(bar()).toMatch(/^Đã lưu lúc/));
      expect(retryButtons()).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('a save that failed during the run and again at the end: "Chưa lưu được.", not "đang thử lại"', async () => {
    progress.mockImplementation(down);
    // Long enough for a save during the run, which marks the run unconfirmed.
    const payload = bankPayload();
    payload.questions = ['alpha', 'beta', 'gamma', 'delta'].flatMap((key) => ['meaning', 'form'].map((skill) => (
      { ...payload.questions[0], qid: `${key}-${skill}`, item_key: key, skill, prompt: `Meaning of ${key} (${skill})?` })));
    bankRead.mockImplementation(async () => payload);
    render(<QuizPlayer />);
    let warned = false;
    for (let i = 0; i < 8; i += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'first' }));
      const next = await screen.findByRole('button', { name: 'Câu tiếp theo' });
      await act(async () => {});
      warned = warned || bar() === 'Chưa lưu được, đang thử lại';
      fireEvent.click(next);
    }
    await result();
    expect(warned).toBe(true);
    expect(bar()).toBe('Chưa lưu được.');
  });

  it('the network back on the result page: sent by itself, and the bar says saved though the run is still to be closed', async () => {
    progress.mockImplementation(down);
    render(<QuizPlayer />);
    await answerAll();
    await result();
    expect(bar()).toBe('Chưa lưu được.');
    progress.mockImplementation(async () => ({ ok: true }));
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(bar()).toMatch(/^Đã lưu lúc/));
    expect(retryButtons()).toHaveLength(1);
  });

  it('every answer saved and only the closing step fails: the bar keeps "Đã lưu lúc"', async () => {
    (window as any).api.patchWith.mockImplementation(down);
    render(<QuizPlayer />);
    await answerAll();
    await result();
    expect(retryButtons()).toHaveLength(1);
    expect(bar()).toMatch(/^Đã lưu lúc/);
  });

  it('Thoát while it is still not saved asks first', async () => {
    progress.mockImplementation(down);
    render(<QuizPlayer />);
    await answerAll();
    await result();
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    expect(await screen.findByText(/Còn 4 câu chưa lưu/)).toBeTruthy();
    expect(location.assign).not.toHaveBeenCalled();
  });
});

describe('flag off: the page as today', () => {
  it('renders the old player, no room', async () => {
    setFlag(false);
    const view = render(<QuizPlayer />);
    await screen.findByRole('heading', { name: 'Từ vựng chủ đề Môi trường' });
    expect(view.container.querySelector('[data-exam-room]')).toBeNull();
    expect(view.container.querySelector('aver-chrome')).not.toBeNull();
    expect(view.container.querySelector('.av2-root, [data-legacy-room-root]')).toBeNull();
    expect(screen.getByText('Đã thuộc 0/2')).toBeTruthy();
  });

  it('keeps window.confirm for the reset', async () => {
    setFlag(false);
    resume = MASTERED;
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    render(<QuizPlayer />);
    fireEvent.click(await screen.findByRole('button', { name: /Làm lại từ đầu/ }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });
});

describe('D-022 return_to course lesson link on summary', () => {
  async function finishRound() {
    for (let i = 0; i < 4; i += 1) {
      const choice = await screen.findByRole('button', { name: 'first' });
      fireEvent.click(choice);
      const nextBtn = await screen.findByRole('button', { name: /Câu tiếp theo|Hoàn thành|Tiếp/ });
      fireEvent.click(nextBtn);
    }
    await screen.findByRole('heading', { name: /Xong phiên|Hoàn tất phiên/ });
  }

  it('shows "Về bài giảng" before "Về Quick Check" for safe internal return_to and binds valid course_lesson_id on start (not end)', async () => {
    const lessonUuid = '22222222-0000-0000-0000-000000000002';
    scope.params = new URLSearchParams(`bank=${BANK_ID}&course_lesson_id=${lessonUuid}&return_to=/course/learn/C1/B02`);
    render(<QuizPlayer />);
    await finishRound();
    const lessonLink = screen.getByRole('link', { name: 'Về bài giảng' }) as HTMLAnchorElement;
    expect(lessonLink.getAttribute('href')).toBe('/course/learn/C1/B02');
    const areaLink = screen.getByRole('link', { name: 'Về Quick Check' }) as HTMLAnchorElement;
    expect(areaLink.getAttribute('href')).toBe('/vocabulary/practice');
    const postCalls = (window as any).api.postWith.mock.calls;
    const startCall = postCalls.find((call: any[]) => call[0] === '/api/quiz/sessions');
    expect(startCall?.[1]).toMatchObject({ bank_id: BANK_ID, course_lesson_id: lessonUuid });
    const patchCalls = (window as any).api.patchWith.mock.calls;
    expect(patchCalls.at(-1)?.[1]).toMatchObject({ ended_by: 'completed' });
    expect(patchCalls.at(-1)?.[1]?.course_lesson_id).toBeUndefined();
  });

  it('omits course_lesson_id on start and end when opened without a lesson source', async () => {
    scope.params = new URLSearchParams(`bank=${BANK_ID}`);
    render(<QuizPlayer />);
    await finishRound();
    const postCalls = (window as any).api.postWith.mock.calls;
    const startCall = postCalls.find((call: any[]) => call[0] === '/api/quiz/sessions');
    expect(startCall?.[1]?.course_lesson_id).toBeUndefined();
    const patchCalls = (window as any).api.patchWith.mock.calls;
    expect(patchCalls.at(-1)?.[1]?.course_lesson_id).toBeUndefined();
  });

  it('shows "Về bài giảng" in legacy summary too when flag is off', async () => {
    setFlag(false);
    scope.params = new URLSearchParams(`bank=${BANK_ID}&return_to=/course/learn/C1/B02`);
    render(<QuizPlayer />);
    await finishRound();
    const lessonLink = screen.getByRole('link', { name: 'Về bài giảng' }) as HTMLAnchorElement;
    expect(lessonLink.getAttribute('href')).toBe('/course/learn/C1/B02');
  });

  it('ignores external or protocol-relative return_to and keeps standard buttons unchanged', async () => {
    scope.params = new URLSearchParams(`bank=${BANK_ID}&return_to=https://evil.example/phish`);
    render(<QuizPlayer />);
    await finishRound();
    expect(screen.queryByRole('link', { name: 'Về bài giảng' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Về Quick Check' }).getAttribute('href')).toBe('/vocabulary/practice');
  });

  it('omits course_lesson_id and zero-scores end payload when reviewing a mastered unmanaged bank', async () => {
    const lessonUuid = '22222222-0000-0000-0000-000000000002';
    resume = MASTERED;
    scope.params = new URLSearchParams(`bank=${BANK_ID}&course_lesson_id=${lessonUuid}&return_to=/course/learn/C1/B02`);
    render(<QuizPlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ôn tập lại' }));
    await finishRound();
    const postCalls = (window as any).api.postWith.mock.calls;
    const startCall = postCalls.find((call: any[]) => call[0] === '/api/quiz/sessions');
    expect(startCall?.[1]?.course_lesson_id).toBeUndefined();
    expect(postCalls.some((call: any[]) => String(call[0]).endsWith('/progress'))).toBe(false);
    const patchCalls = (window as any).api.patchWith.mock.calls;
    expect(patchCalls.at(-1)?.[1]).toMatchObject({ ended_by: 'completed', total_questions: 0, total_correct: 0, total_wrong: 0 });
    expect(patchCalls.at(-1)?.[1]?.course_lesson_id).toBeUndefined();
  });

  it('retains sessionId and payload to retry end_session from summary after two 503 failures', async () => {
    const lessonUuid = '22222222-0000-0000-0000-000000000002';
    scope.params = new URLSearchParams(`bank=${BANK_ID}&course_lesson_id=${lessonUuid}&return_to=/course/learn/C1/B02`);
    const patchMock = (window as any).api.patchWith;
    patchMock
      .mockRejectedValueOnce(Object.assign(new Error('lesson save unavailable'), { status: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error('lesson save unavailable'), { status: 503 }))
      .mockResolvedValueOnce({ id: SESSION_ID, ended_by: 'completed' });
    render(<QuizPlayer />);
    await finishRound();
    expect(await screen.findByText(/Chưa xác nhận lưu hết tiến độ/)).toBeTruthy();
    const retryBtn = await screen.findByRole('button', { name: 'Thử lưu lại' });
    expect(patchMock).toHaveBeenCalledTimes(2);
    const firstEndUrl = patchMock.mock.calls[0][0];
    const firstEndBody = patchMock.mock.calls[0][1];
    expect(patchMock.mock.calls[1][0]).toBe(firstEndUrl);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.queryByText(/Chưa xác nhận lưu hết tiến độ/)).toBeNull());
    expect(patchMock).toHaveBeenCalledTimes(3);
    expect(patchMock.mock.calls[2][0]).toBe(firstEndUrl);
    expect(patchMock.mock.calls[2][1]).toEqual(firstEndBody);
  });

  it('keeps session open instead of sending paused when initial outbox flush fails, then flushes answers before completing on retry', async () => {
    const lessonUuid = '22222222-0000-0000-0000-000000000002';
    scope.params = new URLSearchParams(`bank=${BANK_ID}&course_lesson_id=${lessonUuid}&return_to=/course/learn/C1/B02`);
    const events: string[] = [];
    let failProgress = true;
    progress = vi.fn(async () => {
      if (failProgress) throw Object.assign(new Error('progress offline'), { status: 503 });
      events.push('progress');
      return { ok: true };
    });
    const patchMock = vi.fn(async (_url: string, body: Record<string, unknown>) => {
      events.push(`end:${String(body.ended_by)}`);
      return { id: SESSION_ID, ended_by: 'completed' };
    });
    (window as any).api.patchWith = patchMock;

    render(<QuizPlayer />);
    await finishRound();

    expect(await screen.findByText(/Chưa xác nhận lưu hết tiến độ/)).toBeTruthy();
    expect(patchMock).not.toHaveBeenCalled();

    failProgress = false;
    events.length = 0;
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lưu lại' }));
    await waitFor(() => expect(screen.queryByText(/Chưa xác nhận lưu hết tiến độ/)).toBeNull());
    expect(patchMock).toHaveBeenCalledTimes(1);
    expect(patchMock.mock.calls[0][1]).toMatchObject({ ended_by: 'completed' });
    expect(events.at(-1)).toBe('end:completed');
    expect(events).toContain('progress');
  });

  it.each([undefined, {}, { id: SESSION_ID, ended_by: 'paused' }, { id: SESSION_ID, ended_by: 'time_cap' }])(
    'keeps unconfirmed-save warning when end ACK is %j and clears only on completed',
    async (badAck) => {
      const lessonUuid = '22222222-0000-0000-0000-000000000002';
      scope.params = new URLSearchParams(`bank=${BANK_ID}&course_lesson_id=${lessonUuid}&return_to=/course/learn/C1/B02`);
      const patchMock = (window as any).api.patchWith;
      patchMock
        .mockResolvedValueOnce(badAck as any)
        .mockResolvedValueOnce(badAck as any)
        .mockResolvedValueOnce({ id: SESSION_ID, ended_by: 'completed' });

      render(<QuizPlayer />);
      await finishRound();
      expect(await screen.findByText(/Chưa xác nhận lưu hết tiến độ/)).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: 'Thử lưu lại' }));
      await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(2));
      expect(screen.getByText(/Chưa xác nhận lưu hết tiến độ/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
      await waitFor(() => expect(screen.queryByText(/Chưa xác nhận lưu hết tiến độ/)).toBeNull());
    },
  );

  it('keeps safe return_to (and omits course_lesson_id) on superseded "Mở bản đã sửa" links in QuizRoom', async () => {
    const legacyRow = wire.rows
      .flatMap((row: any) => row.requests.map((req: any) => ({ ...req, case: row.case })))
      .filter((r: any) => r.case.includes('test_eligible_n_minus_one_start_and_corrected_explicit_ack'));
    const legacyBank = JSON.parse(JSON.stringify(
      legacyRow.find((r: any) => r.method === 'GET' && r.status === 200 && r.response?.bank)!.response,
    ));
    const startedLegacy = JSON.parse(JSON.stringify(
      legacyRow.find((r: any) => r.method === 'POST' && r.path === '/api/quiz/sessions' && r.status === 201
        && r.response?.grammar?.bank_id === legacyBank.bank.id)!.response,
    ));
    const lessonUuid = '22222222-0000-0000-0000-000000000001';
    const currentBankId = legacyBank.grammar.current_bank_id;
    const expectedHref = `/quiz?bank=${currentBankId}&return_to=%2Fcourse%2Flearn%2FTMP-ONL-1%2FL01`;

    (window as any).api.getWith = vi.fn(async (url: string) => (url.endsWith('/resume') ? startedLegacy.resume : legacyBank));
    (window as any).api.postWith = vi.fn(async (url: string) => (url === '/api/quiz/sessions' ? startedLegacy : { ok: true }));
    scope.params = new URLSearchParams(`bank=${legacyBank.bank.id}&course_lesson_id=${lessonUuid}&return_to=/course/learn/TMP-ONL-1/L01`);

    const view = render(<QuizPlayer />);
    await screen.findByRole('heading', { name: 'Bài Grammar trước khi sửa' });
    expect(screen.getByRole('link', { name: 'Mở bản đã sửa' }).getAttribute('href')).toBe(expectedHref);

    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục bản trước' }));
    await screen.findByText(legacyBank.bank.title || 'Quick Check');
    expect(screen.getByRole('link', { name: 'Mở bản đã sửa' }).getAttribute('href')).toBe(expectedHref);

    scope.params = new URLSearchParams(`bank=${legacyBank.bank.id}&course_lesson_id=${lessonUuid}&return_to=https://evil.example/phish`);
    view.rerender(<QuizPlayer />);
    await screen.findByRole('heading', { name: 'Bài Grammar trước khi sửa' });
    expect(screen.getByRole('link', { name: 'Mở bản đã sửa' }).getAttribute('href')).toBe(`/quiz?bank=${currentBankId}`);
  });
});

describe('K-D52-S036: Vocab Bank save button in QuizRoom selectedCard Dialog', () => {
  function vocabBankPayload() {
    const base = bankPayload();
    return {
      ...base,
      questions: base.questions.map((item) => ({ ...item, explain: 'Check meaning.' })),
      word_cards: {
        alpha: {
          headword: 'alpha',
          pronunciation: '/ˈæl.fə/',
          part_of_speech: 'noun',
          level: 'B2',
          definition_vi: 'chữ cái đầu tiên',
          definition_en: 'the first letter',
          example: 'Alpha particles move fast.',
          audio_headword: '',
        },
      },
    };
  }

  it('saves selectedCard from quick-lookup Dialog into the vocab bank', async () => {
    bankRead = vi.fn(async () => vocabBankPayload());
    const bankPost = vi.fn(async () => ({
      id: 'bank-alpha',
      headword: 'alpha',
      context_sentence: 'Alpha particles move fast.',
      already_saved: false,
    }));
    const apiMock = (window as any).api;
    apiMock.getWith = vi.fn(async (url: string) => {
      if (url === '/api/vocabulary/bank/stats') return { total: 0 };
      if (url === '/api/vocabulary/bank/') return [];
      if (url.endsWith('/resume')) return resume;
      return bankRead(url);
    });
    const basePostWith = apiMock.postWith;
    apiMock.postWith = vi.fn(async (url: string, body: unknown, hdrs?: unknown, opts?: unknown) => {
      if (url === '/api/vocabulary/bank/') return bankPost(url, body, hdrs, opts);
      return basePostWith(url, body, hdrs, opts);
    });

    render(<QuizPlayer />);
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: 'Xem nhanh thẻ từ' }));

    const dialog = await screen.findByRole('dialog');
    const saveBtn = await within(dialog).findByRole('button', { name: 'Lưu từ kèm câu gốc: alpha' });
    fireEvent.click(saveBtn);

    await within(dialog).findByRole('button', { name: 'Đã lưu vào sổ từ: alpha' });
    expect(bankPost).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'alpha',
        definition_vi: 'chữ cái đầu tiên',
        context_sentence: 'Alpha particles move fast.',
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    );
  });

  it('hides save button in selectedCard Dialog when vocab bank stats fail (403)', async () => {
    bankRead = vi.fn(async () => vocabBankPayload());
    const apiMock = (window as any).api;
    apiMock.getWith = vi.fn(async (url: string) => {
      if (url === '/api/vocabulary/bank/stats') throw Object.assign(new Error('Forbidden'), { status: 403 });
      if (url.endsWith('/resume')) return resume;
      return bankRead(url);
    });

    render(<QuizPlayer />);
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: 'Xem nhanh thẻ từ' }));

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('chữ cái đầu tiên');
    await waitFor(() => expect(apiMock.getWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/stats',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    ));
    expect(within(dialog).queryByRole('button', { name: /Lưu từ|sổ từ/ })).toBeNull();
  });

  it('saves selectedCard from legacy QuizPlayer modal when drill flag is off and hides on 403', async () => {
    setFlag(false);
    bankRead = vi.fn(async () => vocabBankPayload());
    const bankPost = vi.fn(async () => ({
      id: 'bank-alpha',
      headword: 'alpha',
      context_sentence: 'Alpha particles move fast.',
      already_saved: false,
    }));
    const apiMock = (window as any).api;
    apiMock.getWith = vi.fn(async (url: string) => {
      if (url === '/api/vocabulary/bank/stats') return { total: 0 };
      if (url === '/api/vocabulary/bank/') return [];
      if (url.endsWith('/resume')) return resume;
      return bankRead(url);
    });
    const basePostWith = apiMock.postWith;
    apiMock.postWith = vi.fn(async (url: string, body: unknown, hdrs?: unknown, opts?: unknown) => {
      if (url === '/api/vocabulary/bank/') return bankPost(url, body, hdrs, opts);
      return basePostWith(url, body, hdrs, opts);
    });

    const view = render(<QuizPlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'first' }));
    fireEvent.click(await screen.findByRole('button', { name: /Xem nhanh thẻ từ/ }));

    const dialog = await screen.findByRole('dialog');
    const saveBtn = await within(dialog).findByRole('button', { name: 'Lưu từ kèm câu gốc: alpha' });
    fireEvent.click(saveBtn);
    await within(dialog).findByRole('button', { name: 'Đã lưu vào sổ từ: alpha' });
    expect(bankPost).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'alpha',
        definition_vi: 'chữ cái đầu tiên',
        context_sentence: 'Alpha particles move fast.',
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    );

    view.unmount();
    apiMock.getWith = vi.fn(async (url: string) => {
      if (url === '/api/vocabulary/bank/stats') throw Object.assign(new Error('Forbidden'), { status: 403 });
      if (url.endsWith('/resume')) return resume;
      return bankRead(url);
    });
    render(<QuizPlayer />);
    fireEvent.click(await screen.findByRole('button', { name: 'first' }));
    fireEvent.click(await screen.findByRole('button', { name: /Xem nhanh thẻ từ/ }));
    const deniedDialog = await screen.findByRole('dialog');
    await within(deniedDialog).findByText('chữ cái đầu tiên');
    await waitFor(() => expect(apiMock.getWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/stats',
      undefined,
      expect.objectContaining({ noRedirect: true }),
    ));
    expect(within(deniedDialog).queryByRole('button', { name: /Lưu từ|sổ từ/ })).toBeNull();
  });

  it('hides QuizRoom save button on first signed-out render while retaining ownerKey, and prevents retained saveWord even after same-user re-sign-in', async () => {
    bankRead = vi.fn(async () => vocabBankPayload());
    const bankPost = vi.fn(async () => ({
      id: 'bank-alpha',
      headword: 'alpha',
      context_sentence: 'Alpha particles move fast.',
      already_saved: false,
    }));
    const apiMock = (window as any).api;
    apiMock.getWith = vi.fn(async (url: string) => {
      if (url === '/api/vocabulary/bank/stats') return { total: 0 };
      if (url === '/api/vocabulary/bank/') return [];
      if (url.endsWith('/resume')) return resume;
      return bankRead(url);
    });
    const basePostWith = apiMock.postWith;
    apiMock.postWith = vi.fn(async (url: string, body: unknown, hdrs?: unknown, opts?: unknown) => {
      if (url === '/api/vocabulary/bank/') return bankPost(url, body, hdrs, opts);
      return basePostWith(url, body, hdrs, opts);
    });

    // 1. Full QuizPlayer integration: signed-in -> signed-out keeps QuizRoom mounted via retained ownerKey,
    //    passes live vocabOwnerKey=null so save button hides immediately, and reloads on same-user re-sign-in.
    const view = render(<QuizPlayer />);
    await answerShown();
    fireEvent.click(screen.getByRole('button', { name: 'Xem nhanh thẻ từ' }));

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('button', { name: 'Lưu từ kèm câu gốc: alpha' });

    const statsCallsBeforeSignOut = apiMock.getWith.mock.calls.filter(([u]: [string]) => u === '/api/vocabulary/bank/stats').length;
    scope.status = 'signed-out';
    scope.user = null;
    view.rerender(<QuizPlayer />);

    expect(location.replace).not.toHaveBeenCalled();
    expect(within(dialog).queryByRole('button', { name: /Lưu từ|sổ từ/ })).toBeNull();
    expect(apiMock.getWith.mock.calls.filter(([u]: [string]) => u === '/api/vocabulary/bank/stats')).toHaveLength(statsCallsBeforeSignOut);

    scope.status = 'signed-in';
    scope.user = { id: 'learner-a' };
    view.rerender(<QuizPlayer />);
    await within(dialog).findByRole('button', { name: 'Lưu từ kèm câu gốc: alpha' });
    view.unmount();

    // 2. Direct QuizRoom + live vocabOwnerKey probe: proves save button hides on the EXACT first
    //    signed-out render (before effects) and retained saveWord returns { stale: true } with 0 postWith
    //    calls while signed out and even after same-user ('learner-a') re-sign-in.
    const payload = vocabBankPayload();
    const renderStates: Array<{ bank: ReviewVocabBankController | null; domHasSaveDuringRender?: boolean }> = [];
    let latestBank: ReviewVocabBankController | null = null;
    const noop = () => {};
    const asyncNoop = async () => {};

    function RoomWithVocabProbe({ vocabOwnerKey }: { vocabOwnerKey: string | null }) {
      const bank = useReviewVocabBank(true, vocabOwnerKey);
      latestBank = bank;
      renderStates.push({ bank });
      return (
        <QuizRoom
          phase="play"
          ownerKey="learner-a"
          vocabOwnerKey={vocabOwnerKey}
          sessionKey="session-1"
          message=""
          retryable={true}
          bank={payload}
          area={{
            active: 'vocabulary',
            grammar: false,
            backHref: '/quiz',
            backLabel: 'Quay lại',
            lessonBackHref: null,
            lessonBackLabel: '',
            statsHref: '/vocabulary',
            progressPrefix: 'Đã thuộc ',
            masteredNoun: 'Từ đã thuộc',
            hardestNoun: 'Từ hay sai',
          }}
          question={payload.questions[0]}
          itemKey="alpha"
          answerOrder={[0, 1, 2]}
          options={payload.questions[0].options}
          feedback={{
            correct: true,
            value: 0,
            correctText: 'first',
            explain: 'Check meaning.',
            articleUrl: null,
            cardKey: 'alpha',
          }}
          textAnswer=""
          questionNo={1}
          progress={{ mastered: 0, total: 2, remaining: 2 }}
          result={null}
          reviewRows={[]}
          review={false}
          masteryRetained={false}
          saveUnconfirmed={false}
          saveStatus={{ state: 'idle' }}
          pending={0}
          session="active"
          startBusy={false}
          resetBusy={false}
          instruction="Chọn đáp án đúng"
          renderText={(value) => <span>{String(value ?? '')}</span>}
          formatDuration={(seconds) => `${seconds}s`}
          stringList={() => []}
          onText={noop}
          onAnswer={noop}
          onTextEnter={noop}
          onNext={noop}
          onReopen={noop}
          onContinueLegacy={noop}
          onReview={noop}
          onReset={asyncNoop}
          flush={async () => ({ unsaved: 0 })}
          nextButtonRef={createRef<HTMLButtonElement>()}
          reopenButtonRef={createRef<HTMLButtonElement>()}
          textInputRef={createRef<HTMLInputElement>()}
          promptRef={createRef<HTMLParagraphElement>()}
          summaryHeadingRef={createRef<HTMLHeadingElement>()}
        />
      );
    }

    const roomView = render(<RoomWithVocabProbe vocabOwnerKey="learner-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xem nhanh thẻ từ' }));
    const roomDialog = await screen.findByRole('dialog');
    await within(roomDialog).findByRole('button', { name: 'Lưu từ kèm câu gốc: alpha' });
    await waitFor(() => expect(latestBank).not.toBeNull());
    const epoch1Bank = latestBank!;

    const firstSignedOutRenderIndex = renderStates.length;
    roomView.rerender(<RoomWithVocabProbe vocabOwnerKey={null} />);
    expect(renderStates[firstSignedOutRenderIndex]?.bank).toBeNull();
    expect(latestBank).toBeNull();
    expect(within(roomDialog).queryByRole('button', { name: /Lưu từ|sổ từ/ })).toBeNull();

    const whileSignedOut = await epoch1Bank.saveWord({
      headword: 'alpha',
      definitionVi: 'chữ cái đầu tiên',
      contextSentence: 'Alpha particles move fast.',
    });
    expect(whileSignedOut.stale).toBe(true);
    expect(bankPost).toHaveBeenCalledTimes(0);

    // Same-user re-sign-in creates a new epoch; retained epoch-1 saveWord remains permanently stale.
    roomView.rerender(<RoomWithVocabProbe vocabOwnerKey="learner-a" />);
    await within(roomDialog).findByRole('button', { name: 'Lưu từ kèm câu gốc: alpha' });
    await waitFor(() => expect(latestBank).not.toBeNull());
    expect(latestBank!.sessionKey).not.toBe(epoch1Bank.sessionKey);

    const afterReSignIn = await epoch1Bank.saveWord({
      headword: 'alpha',
      definitionVi: 'chữ cái đầu tiên',
      contextSentence: 'Alpha particles move fast.',
    });
    expect(afterReSignIn.stale).toBe(true);
    expect(bankPost).toHaveBeenCalledTimes(0);

    const activeSave = await latestBank!.saveWord({
      headword: 'alpha',
      definitionVi: 'chữ cái đầu tiên',
      contextSentence: 'Alpha particles move fast.',
    });
    expect(activeSave.stale).toBeFalsy();
    expect(activeSave.id).toBe('bank-alpha');
    expect(bankPost).toHaveBeenCalledTimes(1);
    roomView.unmount();
  });
});

describe('QUIZ-GATE-LESSON-BACK-1: lesson-back secondary button on gate screen', () => {
  function grammarBankPayload() {
    const base = bankPayload();
    return {
      ...base,
      bank: { ...base.bank, id: 'grammar-bank-1', title: 'Hiện tại đơn', skill_area: 'grammar' },
    };
  }

  function managedCurrentGrammarBank(overrides: Record<string, unknown> = {}) {
    const rows = wire.rows
      .flatMap((row: any) => row.requests.map((req: any) => ({ ...req, case: row.case })))
      .filter((r: any) => r.case.includes('test_eligible_n_minus_one_start_and_corrected_explicit_ack'));
    const current = JSON.parse(JSON.stringify(
      rows.find((r: any) => r.method === 'GET' && r.status === 200 && r.response?.bank?.grammar_is_current === true)!.response,
    ));
    Object.assign(current.grammar, overrides);
    return current;
  }

  function roomGateProps(
    bank: Record<string, unknown>,
    returnTo: string | null,
    remaining: number,
  ): QuizRoomProps {
    return {
      phase: 'gate',
      ownerKey: 'learner-a',
      sessionKey: 'quiz:gate-test',
      message: '',
      retryable: true,
      bank,
      area: quizAreaModel(bank, returnTo),
      question: null,
      itemKey: '',
      answerOrder: [],
      options: [],
      feedback: null,
      textAnswer: '',
      questionNo: 0,
      progress: { mastered: remaining === 0 ? 2 : 0, total: 2, remaining },
      result: null,
      reviewRows: [],
      review: false,
      masteryRetained: false,
      saveUnconfirmed: false,
      saveStatus: { state: 'idle' },
      pending: 0,
      session: 'active',
      startBusy: false,
      resetBusy: false,
      instruction: '',
      renderText: (v) => String(v ?? ''),
      formatDuration: (s) => `${s}s`,
      stringList: () => [],
      onText: () => {},
      onAnswer: () => {},
      onTextEnter: () => {},
      onNext: () => {},
      onReopen: () => {},
      onContinueLegacy: () => {},
      onReview: () => {},
      onReset: () => {},
      flush: async () => ({ unsaved: 0 }),
      nextButtonRef: { current: null },
      reopenButtonRef: { current: null },
      textInputRef: { current: null },
      promptRef: { current: null },
      summaryHeadingRef: { current: null },
    };
  }

  it('renders secondary lesson-back link on classic gate (flag off) for Grammar Wiki and Course Vocab return_to', async () => {
    setFlag(false);
    resume = MASTERED;
    bankRead = vi.fn(async () => grammarBankPayload());
    scope.params = new URLSearchParams('bank=grammar-bank-1&return_to=/grammar/tenses/present-simple');

    const view = render(<QuizPlayer />);
    const heading = await screen.findByRole('heading', { name: /Bạn đã nắm trọn vẹn các điểm ngữ pháp/ });
    const gate = heading.closest('section')!;
    const grammarBack = within(gate).getByRole('link', { name: 'Về bài vừa đọc' });
    expect(grammarBack.getAttribute('href')).toBe('/grammar/tenses/present-simple');
    expect(grammarBack.className).toContain('av-button-secondary');
    expect(within(gate).getByRole('button', { name: /Ôn tập lại/ })).toBeTruthy();
    expect(within(gate).getByRole('button', { name: /Làm lại từ đầu/ })).toBeTruthy();

    view.unmount();
    bankRead = vi.fn(async () => bankPayload());
    scope.params = new URLSearchParams(`bank=${BANK_ID}&return_to=/course/learn/C1/B02`);
    render(<QuizPlayer />);
    const vocabHeading = await screen.findByRole('heading', { name: /Bạn đã thuộc trọn vẹn bộ từ này/ });
    const vocabGate = vocabHeading.closest('section')!;
    const vocabBack = within(vocabGate).getByRole('link', { name: 'Về bài giảng' });
    expect(vocabBack.getAttribute('href')).toBe('/course/learn/C1/B02');
    expect(vocabBack.className).toContain('av-button-secondary');
  });

  it('omits lesson-back link on classic and practice-room gates when return_to is absent or external', async () => {
    resume = MASTERED;
    bankRead = vi.fn(async () => grammarBankPayload());

    setFlag(false);
    scope.params = new URLSearchParams('bank=grammar-bank-1');
    const classicNoReturn = render(<QuizPlayer />);
    const classicGate = (await screen.findByRole('heading', { name: /Bạn đã nắm trọn vẹn/ })).closest('section')!;
    expect(within(classicGate).queryByRole('link', { name: /Về bài vừa đọc|Về bài giảng/ })).toBeNull();
    classicNoReturn.unmount();

    scope.params = new URLSearchParams('bank=grammar-bank-1&return_to=https://evil.example/phish');
    const classicUnsafe = render(<QuizPlayer />);
    const classicUnsafeGate = (await screen.findByRole('heading', { name: /Bạn đã nắm trọn vẹn/ })).closest('section')!;
    expect(within(classicUnsafeGate).queryByRole('link', { name: /Về bài vừa đọc|Về bài giảng/ })).toBeNull();
    classicUnsafe.unmount();

    setFlag(true);
    scope.params = new URLSearchParams('bank=grammar-bank-1');
    const roomNoReturn = render(<QuizPlayer />);
    const roomGate = (await screen.findByRole('heading', { name: 'Bạn đã nắm hết các điểm ngữ pháp của bài này.' })).closest('section')!;
    expect(within(roomGate).queryByRole('link', { name: /Về bài vừa đọc|Về bài giảng/ })).toBeNull();
    roomNoReturn.unmount();

    scope.params = new URLSearchParams('bank=grammar-bank-1&return_to=//evil.example/phish');
    render(<QuizPlayer />);
    const roomUnsafeGate = (await screen.findByRole('heading', { name: 'Bạn đã nắm hết các điểm ngữ pháp của bài này.' })).closest('section')!;
    expect(within(roomUnsafeGate).queryByRole('link', { name: /Về bài vừa đọc|Về bài giảng/ })).toBeNull();
  });

  it('renders secondary lesson-back link in practice room gate (flag on) across mastered and paused managed states', async () => {
    setFlag(true);
    resume = MASTERED;
    bankRead = vi.fn(async () => grammarBankPayload());
    scope.params = new URLSearchParams('bank=grammar-bank-1&return_to=/grammar/tenses/present-simple');

    const masteredView = render(<QuizPlayer />);
    const masteredGate = (await screen.findByRole('heading', { name: 'Bạn đã nắm hết các điểm ngữ pháp của bài này.' })).closest('section')!;
    const roomBack = within(masteredGate).getByRole('link', { name: 'Về bài vừa đọc' });
    expect(roomBack.getAttribute('href')).toBe('/grammar/tenses/present-simple');
    masteredView.unmount();

    const pausedBank = managedCurrentGrammarBank({ new_starts_enabled: false, can_continue_current: false });
    resume = [];
    bankRead = vi.fn(async () => pausedBank);
    scope.params = new URLSearchParams(`bank=${pausedBank.bank.id}&return_to=/grammar/tenses/present-simple`);

    const pausedRoomView = render(<QuizPlayer />);
    const pausedRoomGate = (await screen.findByRole('heading', { name: 'Bài đang tạm dừng lượt mới' })).closest('section')!;
    expect(within(pausedRoomGate).getByRole('button', { name: 'Mở lại bài' })).toBeTruthy();
    expect(within(pausedRoomGate).getByRole('link', { name: 'Về bài vừa đọc' }).getAttribute('href')).toBe('/grammar/tenses/present-simple');
    pausedRoomView.unmount();

    setFlag(false);
    render(<QuizPlayer />);
    const pausedClassicGate = (await screen.findByRole('heading', { name: 'Bài đang tạm dừng lượt mới' })).closest('section')!;
    expect(within(pausedClassicGate).getByRole('button', { name: 'Mở lại bài' })).toBeTruthy();
    const pausedClassicLink = within(pausedClassicGate).getByRole('link', { name: 'Về bài vừa đọc' });
    expect(pausedClassicLink.getAttribute('href')).toBe('/grammar/tenses/present-simple');
    expect(pausedClassicLink.className).toContain('av-button-secondary');
  });

  it('renders exactly 1 action button (lesson-back link) when remaining > 0 and bank is not managed', () => {
    const unmanagedGrammar = grammarBankPayload();
    const withReturn = render(<QuizRoom {...roomGateProps(unmanagedGrammar, '/grammar/tenses/present-simple', 2)} />);
    const gate = screen.getByRole('heading', { name: 'Bài đang tạm dừng lượt mới' }).closest('section')!;
    expect(within(gate).queryAllByRole('button')).toHaveLength(0);
    const links = within(gate).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toBe('Về bài vừa đọc');
    expect(links[0].getAttribute('href')).toBe('/grammar/tenses/present-simple');
    withReturn.unmount();

    const unmanagedVocab = bankPayload();
    const vocabReturn = render(<QuizRoom {...roomGateProps(unmanagedVocab, '/course/learn/C1/B02', 2)} />);
    const vocabGate = screen.getByRole('heading', { name: 'Bài đang tạm dừng lượt mới' }).closest('section')!;
    expect(within(vocabGate).queryAllByRole('button')).toHaveLength(0);
    const vocabLinks = within(vocabGate).getAllByRole('link');
    expect(vocabLinks).toHaveLength(1);
    expect(vocabLinks[0].textContent).toBe('Về bài giảng');
    expect(vocabLinks[0].getAttribute('href')).toBe('/course/learn/C1/B02');
    vocabReturn.unmount();

    render(<QuizRoom {...roomGateProps(unmanagedGrammar, null, 2)} />);
    const emptyGate = screen.getByRole('heading', { name: 'Bài đang tạm dừng lượt mới' }).closest('section')!;
    expect(within(emptyGate).queryAllByRole('button')).toHaveLength(0);
    expect(within(emptyGate).queryAllByRole('link')).toHaveLength(0);
  });

  it('keeps summary screen lesson-back link primary and unchanged across classic and room surfaces', async () => {
    bankRead = vi.fn(async () => grammarBankPayload());
    scope.params = new URLSearchParams('bank=grammar-bank-1&return_to=/grammar/tenses/present-simple');

    setFlag(false);
    const classicView = render(<QuizPlayer />);
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'first' }));
      fireEvent.click(await screen.findByRole('button', { name: /Tiếp/ }));
    }
    const classicSummary = (await screen.findByRole('heading', { name: /Hoàn tất phiên/ })).closest('section')!;
    const classicPrimary = within(classicSummary).getByRole('link', { name: 'Về bài vừa đọc' });
    expect(classicPrimary.getAttribute('href')).toBe('/grammar/tenses/present-simple');
    expect(classicPrimary.className).toContain('av-button-primary');
    expect(within(classicSummary).getByRole('link', { name: '← Về Grammar' }).className).toContain('av-button-secondary');
    classicView.unmount();

    setFlag(true);
    render(<QuizPlayer />);
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'first' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo' }));
    }
    const roomSummary = (await screen.findByRole('heading', { name: 'Xong phiên' })).closest('section')!;
    expect(within(roomSummary).getByRole('link', { name: 'Về bài vừa đọc' }).getAttribute('href')).toBe('/grammar/tenses/present-simple');
    expect(within(roomSummary).getByRole('link', { name: 'Về Grammar' }).getAttribute('href')).toBe('/grammar');
  });
});
