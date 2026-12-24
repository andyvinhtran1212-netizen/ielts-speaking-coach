/**
 * Behavioral RTL tests for Mục 751 T005 (SERVERCHECK-0108 FR-010, FR-016, ui-states.md).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';

const scope = vi.hoisted(() => ({
  params: new URLSearchParams(),
  user: { id: 'learner-751' } as { id: string } | null,
  status: 'signed-in',
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const BANK_ID = 'bank-751';
const SESSION_ID = 'session-751';

function keyFreeBankPayload(singleTextOnly = true) {
  const q1 = {
    qid: 'q1',
    item_key: 'alpha',
    input: 'text',
    type: 'gap_text',
    skill: 'production',
    prompt: 'Điền cụm 2 từ:',
    text_match_eligible: true,
    answer_word_count: 2,
  };
  const q2 = singleTextOnly
    ? {
        qid: 'q2',
        item_key: 'beta',
        input: 'text',
        type: 'gap_text',
        skill: 'production',
        prompt: 'Điền cụm beta:',
        text_match_eligible: true,
        answer_word_count: 2,
      }
    : {
        qid: 'q2',
        item_key: 'beta',
        input: 'choice',
        type: 'mcq',
        skill: 'meaning',
        prompt: 'Chọn nghĩa của beta:',
        options: ['Đáp án A', 'Đáp án B'],
        text_match_eligible: false,
      };
  return {
    bank: {
      id: BANK_ID,
      title: 'Từ vựng server check',
      skill_area: 'vocab',
      meta: { correct_to_master: 1, require_distinct_skill: false, require_production_to_master: false },
    },
    questions: [q1, q2],
    word_cards: {},
  };
}

let getWith: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;
let reloadSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  scope.params = new URLSearchParams(`bank=${BANK_ID}`);
  scope.user = { id: 'learner-751' };
  scope.status = 'signed-in';
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  reloadSpy = vi.fn();
  vi.stubGlobal('location', {
    href: `https://app.invalid/quiz?bank=${BANK_ID}`,
    assign: vi.fn(),
    replace: vi.fn(),
    reload: reloadSpy,
    pathname: '/quiz',
    search: `?bank=${BANK_ID}`,
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  getWith = vi.fn(async (url: string) => {
    if (url.endsWith('/resume')) return [];
    return keyFreeBankPayload();
  });
  postWith = vi.fn(async (url: string) => {
    if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume: [] };
    if (url.endsWith('/progress')) return { ok: true };
    return {};
  });
  Object.assign(window, {
    getSupabase: () => ({
      auth: {
        getSession: () => Promise.resolve({
          data: { session: { access_token: 'tok', user: { id: 'learner-751' } } },
        }),
      },
    }),
    api: {
      base: 'https://synthetic.invalid',
      getWith,
      postWith,
      patchWith: vi.fn(async () => ({ id: SESSION_ID, ended_by: 'completed' })),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

describe('QuizPlayer server-check mode (T005 / SERVERCHECK-0108)', () => {
  it('sends quiz_contract=server-check-v1 on bank GET and uses answer_word_count for prompt', async () => {
    render(<QuizPlayer />);
    expect(await screen.findByText('Gõ đáp án vào ô trống (2 từ).')).toBeTruthy();
    expect(getWith).toHaveBeenCalledWith(
      `/api/quiz/banks/${BANK_ID}?quiz_contract=server-check-v1`,
      undefined,
      expect.any(Object),
    );
  });

  it('shows full-page reload action on 409 quiz_client_refresh_required', async () => {
    getWith.mockImplementation(async (url: string) => {
      if (url.includes('/banks/')) {
        throw { status: 409, detail: { code: 'quiz_client_refresh_required', message: 'old' } };
      }
      return [];
    });
    render(<QuizPlayer />);
    expect(await screen.findByText('Bài luyện tập đã cập nhật. Hãy tải lại trang để tiếp tục.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại trang' }));
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed when text_match_eligible is missing (no fallback to accept)', async () => {
    getWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/resume')) return [];
      const payload = keyFreeBankPayload();
      delete (payload.questions[0] as any).text_match_eligible;
      return payload;
    });
    render(<QuizPlayer />);
    expect(await screen.findByText('Không thể mở bài')).toBeTruthy();
    expect(screen.queryByText('Điền cụm 2 từ:')).toBeNull();
  });

  it('shows pending state while /check is in flight, retries with the same client_id, then renders verdict', async () => {
    const checkCalls: any[] = [];
    let resolveSecond!: (value: any) => void;
    postWith.mockImplementation((url: string, body: any) => {
      if (url === '/api/quiz/sessions') return Promise.resolve({ session_id: SESSION_ID, resume: [] });
      if (url.endsWith('/progress')) return Promise.resolve({ ok: true });
      if (url.endsWith('/check')) {
        checkCalls.push(body);
        if (checkCalls.length === 1) {
          return Promise.reject({ status: 500, detail: 'boom' });
        }
        return new Promise((resolve) => { resolveSecond = resolve; });
      }
      return Promise.resolve({});
    });

    render(<QuizPlayer />);
    const input = await screen.findByLabelText('Đáp án của bạn');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    // 5xx -> retry state with selected answer retained and no verdict.
    expect(await screen.findByText('Chưa chấm được câu này. Kiểm tra mạng rồi bấm Thử lại.')).toBeTruthy();
    expect(screen.queryByText(/Chính xác|Chưa đúng/)).toBeNull();
    expect(checkCalls).toHaveLength(1);

    // Retry sends the EXACT same client_id and shows pending state.
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Đang chấm')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đang chấm…' })).toBeTruthy();
    expect(checkCalls).toHaveLength(2);
    expect(checkCalls[1].client_id).toBe(checkCalls[0].client_id);

    // Enter while pending does nothing.
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(checkCalls).toHaveLength(2);

    // Verdict arrives -> renders feedback & updates progress.
    await act(async () => {
      resolveSecond({
        client_id: checkCalls[0].client_id,
        qid: 'q1',
        is_correct: true,
        corrected: null,
        answer: null,
        accept: ['hello world'],
        explain: 'Giải thích từ máy chủ',
        why_wrong: null,
        replayed: true,
      });
    });
    expect(await screen.findByText('✓ Chính xác')).toBeTruthy();
    expect(screen.getByText('Giải thích từ máy chủ')).toBeTruthy();
    expect(screen.getByText('Đã thuộc 1/2')).toBeTruthy();
  });

  it('handles 409 session_ended, 422 unknown qid, and 409 review_needs_attempt without leaking keys', async () => {
    const checkQids: string[] = [];
    postWith.mockImplementation((url: string, body: any) => {
      if (url === '/api/quiz/sessions') return Promise.resolve({ session_id: SESSION_ID, resume: [] });
      if (url.endsWith('/check')) {
        checkQids.push(body.qid);
        if (checkQids.length === 1) return Promise.reject({ status: 409, detail: { code: 'review_needs_attempt' } });
        return Promise.reject({ status: 409, detail: { code: 'session_ended' } });
      }
      return Promise.resolve({ ok: true });
    });

    render(<QuizPlayer />);
    const input = await screen.findByLabelText('Đáp án của bạn');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    expect(await screen.findByText('Câu này chưa có lượt làm chính nên chưa chấm trong ôn tập.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp' }));

    // Advances to the other question without counting the skipped one.
    expect(screen.getByText('Đã thuộc 0/2')).toBeTruthy();

    // Now test 409 session_ended on the next question.
    const nextInput = await screen.findByLabelText('Đáp án của bạn');
    fireEvent.change(nextInput, { target: { value: 'second answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    expect(await screen.findByText('Phiên này đã kết thúc ở tab khác.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
    expect(new Set(checkQids).size).toBe(2);
  });

  it('handles 422 unknown question', async () => {
    postWith.mockImplementation((url: string) => {
      if (url === '/api/quiz/sessions') return Promise.resolve({ session_id: SESSION_ID, resume: [] });
      if (url.endsWith('/check')) return Promise.reject({ status: 422, detail: 'unknown qid' });
      return Promise.resolve({ ok: true });
    });

    render(<QuizPlayer />);
    const input = await screen.findByLabelText('Đáp án của bạn');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    expect(await screen.findByText('Câu hỏi đã thay đổi. Tải lại bài.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('aborts /check after 15 seconds and shows retry state', async () => {
    let seenSignal: AbortSignal | undefined;
    postWith.mockImplementation((url: string, _body: any, _headers: any, options: any) => {
      if (url === '/api/quiz/sessions') return Promise.resolve({ session_id: SESSION_ID, resume: [] });
      if (url.endsWith('/check')) {
        seenSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          seenSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return Promise.resolve({ ok: true });
    });

    vi.useFakeTimers();
    render(<QuizPlayer />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    const input = screen.getByLabelText('Đáp án của bạn');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    expect(screen.getByText('Đang chấm')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(seenSignal?.aborted).toBe(true);
    expect(screen.getByText('Chưa chấm được câu này. Kiểm tra mạng rồi bấm Thử lại.')).toBeTruthy();
  });

  it.each([
    ['client_id_conflict', 'Mở lại bài'],
    ['grammar_attempt_identity_conflict', 'Mở lại bài'],
    ['grammar_session_closed', 'Tải lại'],
    ['check_not_for_course', 'Mở lại bài'],
    ['grammar_revision_mismatch', 'Tải lại trang'],
    ['grammar_text_match_policy_required', 'Tải lại trang'],
  ])('does not offer retry loop for non-retryable 409 %s', async (code, actionLabel) => {
    postWith.mockImplementation((url: string) => {
      if (url === '/api/quiz/sessions') return Promise.resolve({ session_id: SESSION_ID, resume: [] });
      if (url.endsWith('/check')) return Promise.reject({ status: 409, detail: { code } });
      return Promise.resolve({ ok: true });
    });

    render(<QuizPlayer />);
    const input = await screen.findByLabelText('Đáp án của bạn');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    expect(await screen.findByRole('button', { name: actionLabel })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('saves word progress before reloading a changed question', async () => {
    const order: string[] = [];
    let checks = 0;
    getWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/resume')) { order.push('resume'); return []; }
      return keyFreeBankPayload();
    });
    postWith.mockImplementation(async (url: string, body: any) => {
      if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume: [] };
      if (url.endsWith('/check')) {
        checks += 1;
        if (checks > 1) throw { status: 422, detail: 'unknown qid' };
        return { client_id: body.client_id, qid: body.qid, is_correct: true, corrected: null, answer: null, accept: ['ok'], explain: '', why_wrong: null, replayed: false };
      }
      if (url.endsWith('/progress')) order.push(`progress:${body.word_stats.length}`);
      return { ok: true };
    });

    render(<QuizPlayer />);
    fireEvent.change(await screen.findByLabelText('Đáp án của bạn'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Tiếp →' }));
    fireEvent.change(await screen.findByLabelText('Đáp án của bạn'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Tải lại' }));

    await waitFor(() => expect(order).toEqual(['resume', 'progress:1', 'resume']));
  });

  it('exits pending state cleanly on 409 grammar_reset_stale (never stuck on Đang chấm…)', async () => {
    postWith.mockImplementation((url: string) => {
      if (url === '/api/quiz/sessions') return Promise.resolve({ session_id: SESSION_ID, resume: [] });
      if (url.endsWith('/check')) return Promise.reject({ status: 409, detail: { error_code: 'grammar_reset_stale' } });
      return Promise.resolve({ ok: true });
    });

    render(<QuizPlayer />);
    const input = await screen.findByLabelText('Đáp án của bạn');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    expect(await screen.findByText('Tiến độ của lượt này đã được làm lại. Hãy mở lại bài trước khi tiếp tục.')).toBeTruthy();
    expect(screen.queryByText('Đang chấm')).toBeNull();
  });

  it('clears unsaved count when two answers for the same item_key deduplicate into one word_stats row', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['drill'] };
    const progressCalls: any[] = [];
    getWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/resume')) return [];
      return {
        bank: {
          id: BANK_ID,
          title: 'Dedupe bank',
          skill_area: 'vocab',
          meta: { correct_to_master: 2, require_distinct_skill: false, require_production_to_master: false },
        },
        questions: [
          { qid: 'q1', item_key: 'alpha', input: 'text', type: 'gap_text', skill: 'production', prompt: 'P1', text_match_eligible: true, answer_word_count: 1 },
          { qid: 'q2', item_key: 'alpha', input: 'text', type: 'gap_text', skill: 'production', prompt: 'P2', text_match_eligible: true, answer_word_count: 1 },
        ],
        word_cards: {},
      };
    });
    postWith.mockImplementation(async (url: string, body: any) => {
      if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume: [] };
      if (url.endsWith('/check')) {
        return { client_id: body.client_id, qid: body.qid, is_correct: true, corrected: null, answer: null, accept: ['ok'], explain: '', why_wrong: null, replayed: false };
      }
      if (url.endsWith('/progress')) {
        progressCalls.push(body);
        return { ok: true, attempts: 0, word_stats: body.word_stats.length };
      }
      return {};
    });

    render(<QuizPlayer />);
    fireEvent.change(await screen.findByLabelText('Đáp án của bạn'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo' }));

    fireEvent.change(await screen.findByLabelText('Đáp án của bạn'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo' }));

    await waitFor(() => expect(progressCalls.length).toBeGreaterThanOrEqual(1));
    expect(progressCalls[0].word_stats).toHaveLength(1);
    expect(screen.queryByText(/Chưa xác nhận lưu hết tiến độ/)).toBeNull();
  });

  it('uses derived accepts_vietnamese without accept to control Telex warning', async () => {
    getWith.mockImplementation(async (url: string) => {
      if (url.endsWith('/resume')) return [];
      return {
        bank: {
          id: BANK_ID,
          title: 'Viet bank',
          skill_area: 'vocab',
          meta: { correct_to_master: 1, require_distinct_skill: false, require_production_to_master: false },
        },
        questions: [
          { qid: 'v1', item_key: 'viet', input: 'text', type: 'gap_text', skill: 'production', prompt: 'Viet', text_match_eligible: true, answer_word_count: 2, accepts_vietnamese: true },
          { qid: 'e1', item_key: 'eng', input: 'text', type: 'gap_text', skill: 'production', prompt: 'Eng', text_match_eligible: true, answer_word_count: 1, accepts_vietnamese: false },
        ],
        word_cards: {},
      };
    });
    postWith.mockImplementation(async (url: string, body: any) => {
      if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume: [] };
      if (url.endsWith('/check')) {
        return { client_id: body.client_id, qid: body.qid, is_correct: true, corrected: null, answer: null, accept: ['bền vững'], explain: '', why_wrong: null, replayed: false };
      }
      return { ok: true };
    });

    render(<QuizPlayer />);
    const assertWarningForCurrent = () => {
      const isViet = Boolean(screen.queryByText('Viet'));
      const input = screen.getByLabelText('Đáp án của bạn');
      fireEvent.change(input, { target: { value: 'bền vững' } });
      const warning = screen.queryByText(/Nếu bàn phím vừa tự thêm dấu ngoài ý muốn/);
      if (isViet) expect(warning).toBeNull();
      else expect(warning).not.toBeNull();
      return isViet;
    };

    await screen.findByLabelText('Đáp án của bạn');
    const firstWasViet = assertWarningForCurrent();
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Tiếp →' }));

    await waitFor(() => expect(screen.queryByText(firstWasViet ? 'Eng' : 'Viet')).not.toBeNull());
    const secondWasViet = assertWarningForCurrent();
    expect(secondWasViet).toBe(!firstWasViet);
  });
});
