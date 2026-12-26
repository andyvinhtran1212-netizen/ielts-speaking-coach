// VOCAB-SAVE-HANG-1 (mục 964, D-1243): a save the server never answers must end
// in a button to save again within 31 s, on the old page and in the new room,
// and saving again keeps the same id so the server counts it once.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { D1ExercisePlayer } from '@/app/(authed-d1-exercise)/vocabulary/fill-in/d1-exercise-player';
import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';
import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { FillInV2 } from '@/components/learner/vocabulary/fill-in-v2';

const scope = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params, usePathname: () => '/', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const never = () => new Promise<never>(() => {});
const elapse = (seconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** Timers go fake only once the page is up: the room's code arrives by import(). */
const freezeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

type Sent = { url: string; body: any; signal: AbortSignal };
let location: { href: string; assign: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn>; pathname: string; search: string };

function openPage(pathname: string, search: string, drill: boolean) {
  location = { href: `https://app.invalid${pathname}${search}`, assign: vi.fn(), replace: vi.fn(), pathname, search };
  vi.stubGlobal('location', location);
  scope.params = new URLSearchParams(search);
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: drill ? ['drill'] : [] };
}
const stayed = () => {
  expect(location.replace).not.toHaveBeenCalled();
  expect(location.assign).not.toHaveBeenCalled();
  expect(location.href).not.toMatch(/login/);
};

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => {
  vi.stubGlobal('history', { ...window.history, replaceState: vi.fn() });
  Object.assign(window, {
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1', user: { id: 'learner-a' } } }, error: null }) } }),
  });
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__; delete (window as any).__averAuthMeSingleFlight;
});

describe.each([['old page', D1ExercisePlayer], ['new page', FillInV2]] as const)('fill-in, %s', (_name, Page) => {
  const SESSION = '99999999-9999-4999-8999-999999999999';
  const ids = ['11111111-1111-4111-8111-111111111111'];
  const exercises = ids.map((id) => ({ id, sentence: 'She is ___ today.', options: ['happy', 'table', 'run', 'blue'], answer: 'happy', source: 'admin_fallback', word: 'happy' }));
  const attemptAck = { attempt_id: '33333333-3333-4333-8333-333333333333', persisted: true, replayed: false, is_correct: true, correct_answer: 'happy', score: 1, srs_updated: false, srs_rating: null };
  const summary = { session_id: SESSION, total_count: 1, correct_count: 1, wrong: [], correct: [{ exercise_id: ids[0], sentence: 'She is ___ today.', answer: 'happy', user_answer: 'happy', correct_answer: 'happy' }] };
  let attempts: Sent[]; let completes: Sent[];
  let attempt: () => Promise<Response>; let complete: () => Promise<Response>;

  beforeEach(async () => {
    openPage('/vocabulary/fill-in', '', false);
    attempts = []; completes = [];
    attempt = async () => json(attemptAck); complete = async () => json(summary);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/auth/me')) return json({ d1_enabled: true });
      const sent = { url, body: init.body ? JSON.parse(String(init.body)) : null, signal: init.signal! };
      if (url.endsWith('/attempt')) { attempts.push(sent); return attempt(); }
      if (url.endsWith('/complete')) { completes.push(sent); return complete(); }
      return json({ session_id: SESSION, exercises, total: exercises.length });
    }));
    Object.assign(window, { api: { base: 'https://api.invalid', get: vi.fn() } });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
    await screen.findByRole('button', { name: /^happy/ });
    freezeClock();
  });
  const answer = async () => { fireEvent.click(screen.getByRole('button', { name: /^happy/ })); await elapse(0); };

  it('a dead connection ends in Thử lưu lại within 31 s; saving again keeps the id', async () => {
    attempt = never;
    await answer();
    await elapse(14);
    expect(attempts).toHaveLength(1);
    await elapse(17);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((sent) => sent.signal.aborted)).toBe(true);
    const again = screen.getByRole('button', { name: 'Thử lưu lại' }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    attempt = async () => json(attemptAck);
    fireEvent.click(again);
    await elapse(0);
    expect(screen.queryByRole('button', { name: 'Thử lưu lại' })).toBeNull();
    expect(attempts).toHaveLength(3);
    expect(new Set(attempts.map((sent) => sent.body.client_attempt_id)).size).toBe(1);
  });

  it('one hung save is sent again by itself, and its 401 that arrives late moves nobody', async () => {
    let late: (response: Response) => void = () => {};
    attempt = () => (attempts.length === 1 ? new Promise((resolve) => { late = resolve; }) : never());
    await answer();
    await elapse(16);
    expect(attempts).toHaveLength(2);
    late(json({ detail: 'expired' }, 401));
    await elapse(1);
    stayed();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].signal.aborted).toBe(false);
  });

  it('a server that takes 10 s saves without a second request', async () => {
    attempt = () => new Promise((resolve) => { setTimeout(() => resolve(json(attemptAck)), 10000); });
    await answer();
    await elapse(10);
    expect(attempts).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Thử lưu lại' })).toBeNull();
    expect(screen.getByText(/Đã lưu bài\./)).toBeTruthy();
  });

  it('a hung end of session gives Thử lại after 15 s, and the end is sent again only on the press', async () => {
    complete = never;
    await answer();
    fireEvent.click(screen.getByRole('button', { name: /tổng kết|kết quả|Tiếp|Xem/i }));
    await elapse(15);
    expect(completes).toHaveLength(1);
    expect(completes[0].signal.aborted).toBe(true);
    complete = async () => json(summary);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await elapse(0);
    expect(completes).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });
});

describe.each([['old page', false], ['new room', true]] as const)('flashcards, %s', (_name, drill) => {
  const CARD = '11111111-1111-4111-8111-111111111111';
  const receipt = { vocab_id: CARD, status: 'success', replayed: false, interval_days: 1, ease_factor: 2.5, review_count: 1, next_review_at: '2026-12-26T00:00:00Z' };
  let sends: Sent[]; let review: () => Promise<Response>;

  beforeEach(async () => {
    openPage('/vocabulary/flashcards/study', '?stack=auto:due', drill);
    sends = []; review = async () => json(receipt);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/review')) { sends.push({ url, body: JSON.parse(String(init.body)), signal: init.signal! }); return review(); }
      return json({ stack_id: 'auto:due', cards: [{ id: CARD, headword: 'resilient', definition_vi: 'kiên cường', source_type: 'manual', review: null }] });
    }));
    Object.assign(window, { api: { base: 'https://api.invalid' } });
    render(<FlashcardStudyPlayer />);
    await screen.findAllByRole('button', { name: /lật/i });
    await act(async () => {}); // the key listener is added in an effect
    fireEvent.keyDown(document.body, { key: ' ' });
    freezeClock();
  });
  const rate = async () => { fireEvent.keyDown(document.body, { key: '3' }); await elapse(0); };

  it('a hung save gives Thử lưu lại after 15 s; saving again keeps the id', async () => {
    review = never;
    await rate();
    await elapse(14);
    expect(screen.queryByRole('button', { name: 'Thử lưu lại' })).toBeNull();
    await elapse(1);
    expect(sends).toHaveLength(1);
    expect(sends[0].signal.aborted).toBe(true);
    review = async () => json(receipt);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await elapse(0);
    expect(sends).toHaveLength(2);
    expect(sends[1].body).toEqual(sends[0].body);
    expect(screen.queryByRole('button', { name: 'Thử lưu lại' })).toBeNull();
  });

  it('a 401 that arrives after the deadline opens no sign-in and moves nobody', async () => {
    let late: (response: Response) => void = () => {};
    review = () => (sends.length === 1 ? new Promise((resolve) => { late = resolve; }) : never());
    await rate();
    await elapse(15);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await elapse(0);
    late(json({ detail: 'expired' }, 401));
    await elapse(1);
    stayed();
    expect(screen.queryByText('Phiên đăng nhập đã hết hạn')).toBeNull();
    expect(sends).toHaveLength(2);
  });
});

describe.each([['old page', false], ['new room', true]] as const)('quiz, %s', (_name, drill) => {
  const SESSION = 'session-1';
  const QUESTIONS = 30;
  const bank = {
    bank: { id: 'vocab-bank-1', title: 'Môi trường', skill_area: 'vocab', meta: { require_production_to_master: false } },
    questions: Array.from({ length: QUESTIONS }, (_, i) => ({ qid: `q${i}`, item_key: `word${Math.floor(i / 2)}`, input: 'choice', skill: i % 2 ? 'form' : 'meaning', prompt: `Question ${i}?`, options: ['first', 'second', 'third'], answer: 0 })),
    word_cards: {},
  };
  let saves: Sent[]; let ends: Sent[]; let stored: Map<string, unknown>;
  let save: () => Promise<unknown>; let end: () => Promise<unknown>;

  beforeEach(async () => {
    openPage('/quiz', '?bank=vocab-bank-1', drill);
    saves = []; ends = []; stored = new Map();
    save = async () => ({ ok: true }); end = async () => ({ id: SESSION, ended_by: 'completed' });
    vi.stubGlobal('fetch', vi.fn(async () => json({})));
    Object.assign(window, { api: {
      base: 'https://api.invalid',
      getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? [] : bank)),
      postWith: vi.fn(async (url: string, body: any, _headers: unknown, options: { signal: AbortSignal }) => {
        if (url === '/api/quiz/sessions') return { session_id: SESSION, resume: [] };
        if (!url.endsWith('/progress')) return {};
        saves.push({ url, body, signal: options.signal });
        const ack = await save();
        for (const row of body.attempts) stored.set(row.client_id, row);
        return ack;
      }),
      patchWith: vi.fn(async (url: string, body: unknown, _headers: unknown, options: { signal: AbortSignal }) => { ends.push({ url, body, signal: options.signal }); return end(); }),
    } });
    render(<QuizPlayer />);
    await screen.findByRole('button', { name: 'first' });
    freezeClock();
  });
  const playAll = async () => {
    for (let i = 0; i < QUESTIONS; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'first' }));
      await elapse(0);
      fireEvent.click(screen.getByRole('button', { name: /Câu tiếp theo|Hoàn thành|Tiếp/ }));
      await elapse(0);
    }
  };
  const again = () => screen.queryByRole('button', { name: 'Thử lưu lại' });

  it('dead from question 1, 30 questions: the button is there within 31 s, then all 30 are saved and the session ends once', async () => {
    save = never;
    await playAll();
    expect(again()).toBeNull();
    await elapse(31);
    expect(again()).toBeTruthy();
    expect(ends).toHaveLength(0);
    expect(saves).toHaveLength(2);
    expect(saves.every((sent) => sent.signal.aborted)).toBe(true);
    save = async () => ({ ok: true });
    fireEvent.click(again()!);
    await elapse(0);
    expect(stored.size).toBe(QUESTIONS);
    expect(ends).toHaveLength(1);
    expect(again()).toBeNull();
  });

  it('one hung save, then a hung end: the button is there within 31 s and the end went out once', async () => {
    save = () => (saves.length === 1 ? never() : Promise.resolve({ ok: true }));
    end = never;
    await playAll();
    await elapse(31);
    expect(again()).toBeTruthy();
    expect(stored.size).toBe(QUESTIONS);
    expect(ends).toHaveLength(1);
    expect(ends[0].signal.aborted).toBe(true);
    end = async () => ({ id: SESSION, ended_by: 'completed' });
    fireEvent.click(again()!);
    await elapse(0);
    expect(ends).toHaveLength(2);
    expect(ends[1].body).toEqual(ends[0].body);
    expect(again()).toBeNull();
  });

  it('a 401 that arrives after the deadline moves nobody', async () => {
    let late: () => void = () => {};
    save = () => (saves.length === 1
      ? new Promise((_resolve, reject) => { late = () => reject(Object.assign(new Error('expired'), { status: 401 })); })
      : Promise.resolve({ ok: true }));
    await playAll();
    await elapse(15);
    late();
    await elapse(1);
    stayed();
    expect(screen.queryByText('Phiên đăng nhập đã hết hạn')).toBeNull();
    expect(ends).toHaveLength(1);
  });

  it('a server that takes 10 s saves and ends normally', async () => {
    save = () => new Promise((resolve) => { setTimeout(() => resolve({ ok: true }), 10000); });
    end = () => new Promise((resolve) => { setTimeout(() => resolve({ id: SESSION, ended_by: 'completed' }), 10000); });
    await playAll();
    await elapse(60);
    expect(stored.size).toBe(QUESTIONS);
    expect(ends).toHaveLength(1);
    expect(screen.getByRole('heading', { name: /Xong phiên|Hoàn tất phiên/ })).toBeTruthy();
    expect(again()).toBeNull();
  });
});
