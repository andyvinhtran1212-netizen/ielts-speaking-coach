// Mục 978: a request the network swallows (no reply, no error) must not leave dictation on
// "Đang chấm…" or "Đang xác nhận…" forever. Every wait has a deadline and keeps the receipt.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';

const playback = vi.hoisted(() => ({ flush: { current: async () => {} } as { current: () => Promise<void> } }));
const route = vi.hoisted(() => ({ params: new URLSearchParams() }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '00000000-0000-4000-8000-000000000456' } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/listening-drill-playback', () => ({ useListeningDrillPlayback: () => playback.flush }));

const REFERENCE = 'Good morning.';
const NO_GRADE = 'Không chấm được câu trả lời. Kiểm tra kết nối và thử lại.';
const SAVED = '✓ Đã lưu & xác nhận';
const SESSION = '/api/listening/tests/dictation/session';
const receipts = () => Object.keys(localStorage).filter((key) => key.startsWith('av:dictation:v1:'));

type Options = { signal?: AbortSignal };
/** Never answers; only a cancelled request ends, as `fetch` does. */
const hang = (options?: Options) => new Promise<never>((_resolve, reject) => {
  options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
});
const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => { setTimeout(() => resolve(value), ms); });
const httpError = (status: number, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

const grade = (text: string) => {
  const right = text === REFERENCE;
  return {
    score: right ? 1 : 0.5, is_correct: right, correct_words: right ? 2 : 1, total_words: 2,
    grading_version: 'legacy-whitespace-v1', reference_sha256: null,
    diff: [{ op: 'match', expected: 'Good', actual: 'Good' }, right
      ? { op: 'match', expected: 'morning.', actual: 'morning.' } : { op: 'wrong', expected: 'morning.', actual: text.split(' ')[1] }],
  };
};
const report = (body: any) => {
  const [row] = body.sentences;
  const graded = grade(row.user_transcript);
  return {
    session_id: '00000000-0000-4000-8000-000000000999', attempt_id: 'attempt-1', client_request_id: body.client_request_id,
    test_id: 'test-1', section_num: 1, grading_version: 'legacy-whitespace-v1', reference_sha256: null, total_sentences: 1,
    correct_count: graded.is_correct ? 1 : 0, accuracy: graded.score, total_words: 2, correct_words: graded.correct_words,
    results: [{ sentence_idx: 0, reference: REFERENCE, user_text: row.user_transcript, ...graded, listen_count: row.listen_count ?? 0, time_seconds: row.time_seconds ?? 0 }],
    error_trends: { op_counts: { miss: 0, wrong: graded.is_correct ? 0 : 1, extra: 0 } },
  };
};

let onGrade: (body: any, options?: Options) => Promise<unknown>;
let onPractice: (body: any, options?: Options) => Promise<unknown>;
let onSave: (body: any, options?: Options) => Promise<unknown>;
let onReceipt: () => Promise<unknown>;
/** Reads of the attempt after the page is open. */
let onAttempt: (() => Promise<unknown>) | null;
let sent: Array<{ path: string; options?: Options }>;
const saves = () => sent.filter((call) => call.path === SESSION);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear();
  sent = []; onAttempt = null; playback.flush.current = async () => {};
  route.params = new URLSearchParams('test_id=test-1&section=1');
  window.history.replaceState(null, '', `/listening/dictation/session?${route.params}`);
  vi.stubGlobal('crypto', { randomUUID: () => '550e8400-e29b-41d4-a716-446655440000' });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  onGrade = async (body) => ({ attempt_id: 'attempt-1', sentence_idx: 0, ...grade(body.user_transcript) });
  onPractice = async (body) => grade(body.user_transcript);
  onSave = async (body) => report(body);
  onReceipt = async () => { throw httpError(404); };
  Object.assign(window, { api: {
    get: vi.fn(async (path: string) => {
      if (path.includes('/by-request/')) return onReceipt();
      if (path.includes('/in-progress')) {
        return onAttempt ? onAttempt() : { attempt: {
          attempt_id: 'attempt-1', test_id: 'test-1', section_num: 1, status: 'in_progress', renderer_affinity: 'next',
          grading_version: 'legacy-whitespace-v1', reference_sha256: null, started_at: '2026-10-10T00:00:00Z',
          units: [{ text: REFERENCE, timing: { start: 1, end: 3 }, hints: [] }], answers: [],
        } };
      }
      return { id: 'test-1', title: 'Synthetic dictation', audio_url: '/synthetic.wav', audio_duration_seconds: 5,
        sections: [{ section_num: 1, title: 'Section 1', sentences: [REFERENCE], timings: [{ start: 1, end: 3 }], hints: [[]] }] };
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string, body: any, _headers?: unknown, options?: Options) => {
      sent.push({ path, options });
      if (path.endsWith('/practice')) return onPractice(body, options);
      if (path.includes('/sentences/')) return onGrade(body, options);
      return onSave(body, options);
    }),
  } });
});

afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  delete (window as { api?: unknown }).api; window.history.replaceState(null, '', '/');
});

/** One second at a time: effects (and the timers they start) only run between two `act` calls. */
async function wait(seconds: number) {
  for (let i = 0; i < seconds; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

async function type(text: string) {
  fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: text } });
  fireEvent.click(button('Kiểm tra câu'));
}
async function finish(text = REFERENCE) {
  render(<ListeningDictationSession />);
  await type(text);
  fireEvent.click(await screen.findByRole('button', { name: 'Xem tổng kết' }));
}

describe('dictation grading that gets no reply', () => {
  it('after 15 seconds the learner can fix the text and check again; the result shown is of the new text', async () => {
    onGrade = (_body, options) => hang(options);
    const view = render(<ListeningDictationSession />);
    await type('Good evening');
    await wait(14);
    expect(button('Đang chấm…').disabled).toBe(true);
    await wait(2);
    expect(screen.getByText(NO_GRADE)).toBeTruthy();
    expect(sent[0].options?.signal?.aborted).toBe(true);
    onGrade = async (body) => ({ attempt_id: 'attempt-1', sentence_idx: 0, ...grade(body.user_transcript) });
    await type('Good night');
    await screen.findByRole('button', { name: 'Xem tổng kết' });
    expect(view.container.querySelector('.dict-next-diff')?.textContent).toContain('night');
    expect(view.container.textContent).not.toContain('evening');
  });

  it('retrying a wrong sentence hangs: the box opens again with the message', async () => {
    await finish('Good evening');
    await screen.findByText(SAVED);
    fireEvent.click(button('Luyện lại 1 câu còn sai'));
    onPractice = (_body, options) => hang(options);
    await type(REFERENCE);
    await wait(16);
    expect(screen.getByText(NO_GRADE)).toBeTruthy();
    expect(button('Kiểm tra câu').disabled).toBe(false);
    onPractice = async (body) => grade(body.user_transcript);
    fireEvent.click(button('Kiểm tra câu'));
    expect(await screen.findByRole('button', { name: 'Xem kết quả luyện lại' })).toBeTruthy();
  });
});

describe('dictation saving that gets no reply', () => {
  it('the save hangs and was not stored: keeps the receipt and offers to send again, which works', async () => {
    onSave = (_body, options) => hang(options);
    await finish();
    await wait(16);
    expect(saves()).toHaveLength(1);
    expect(saves()[0].options?.signal?.aborted).toBe(true);
    expect(receipts()).toHaveLength(1);
    onSave = async (body) => report(body);
    fireEvent.click(button(/^Gửi lại/));
    expect(await screen.findByText(SAVED)).toBeTruthy();
    expect(receipts()).toHaveLength(0);
  });

  it('the save hangs but was stored: the receipt read confirms it, one save', async () => {
    let stored: unknown = null;
    onReceipt = async () => { if (stored) return stored; throw httpError(404); };
    onSave = (body, options) => { stored = report(body); return hang(options); };
    await finish();
    await wait(16);
    expect(screen.getByText(SAVED)).toBeTruthy();
    expect(saves()).toHaveLength(1);
  });

  it('a save that answers after 12 seconds is confirmed, one save', async () => {
    onSave = (body) => after(12_000, report(body));
    await finish();
    await wait(13);
    expect(screen.getByText(SAVED)).toBeTruthy();
    expect(saves()).toHaveLength(1);
  });

  it('the first receipt read hangs: not confirmed, nothing sent, receipt kept, and sending again works', async () => {
    onReceipt = hang;
    await finish();
    await wait(14);
    expect(screen.queryByRole('button', { name: /^Gửi lại/ })).toBeNull();
    await wait(2);
    expect(button(/^Gửi lại/).disabled).toBe(false);
    expect(saves()).toHaveLength(0);
    expect(receipts()).toHaveLength(1);
    onReceipt = async () => { throw httpError(404); };
    fireEvent.click(button(/^Gửi lại/));
    expect(await screen.findByText(SAVED)).toBeTruthy();
  });

  it('the attempt read after a mismatch hangs: not confirmed after 15 seconds, receipt kept', async () => {
    onSave = async () => { throw httpError(409, 'Tiến độ canonical không khớp payload hoàn tất.'); };
    render(<ListeningDictationSession />);
    await type(REFERENCE);
    const done = await screen.findByRole('button', { name: 'Xem tổng kết' });
    onAttempt = hang;
    fireEvent.click(done);
    await wait(14);
    expect(screen.queryByRole('button', { name: /^Gửi lại/ })).toBeNull();
    await wait(2);
    expect(button(/^Gửi lại/)).toBeTruthy();
    expect(saves()).toHaveLength(1);
    expect(receipts()).toHaveLength(1);
  });

  it('class homework: a playback log that hangs holds the save back 5 seconds at most', async () => {
    route.params = new URLSearchParams('test_id=test-1&section=1&class_item=00000000-0000-4000-8000-000000000aaa');
    playback.flush.current = () => hang();
    await finish();
    await wait(4);
    expect(saves()).toHaveLength(0);
    await wait(2);
    expect(saves()).toHaveLength(1);
    expect(screen.getByText(SAVED)).toBeTruthy();
  });
});
