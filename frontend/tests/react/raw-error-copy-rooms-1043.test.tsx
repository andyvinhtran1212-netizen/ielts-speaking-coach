// Mục 1043 (V2-RAW-ERROR-COPY-REST-1), the practice rooms: no "Failed to fetch" or
// "HTTP 502" for the learner, and a Listening form that did not load can be tried
// again on the spot.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params, usePathname: () => '/', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }) }));
const page = vi.hoisted(() => ({ ready: true }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => page.ready }));

import { D1ExercisePlayer } from '@/app/(authed-d1-exercise)/vocabulary/fill-in/d1-exercise-player';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';
import { messageOf, VOCAB_GENERIC_ERROR_MESSAGE } from '@/components/vocabulary-workspace';
import { CLIENT_ERROR_COPY, NETWORK_ERROR_COPY, SERVER_ERROR_COPY } from '@/lib/learner-error-message.mjs';

const win = window as any;
const http = (status: number, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function openPage(pathname: string, search = '', surfaces: string[] = []) {
  vi.stubGlobal('location', { href: `https://app.invalid${pathname}${search}`, assign: vi.fn(), replace: vi.fn(), pathname, search });
  scope.params = new URLSearchParams(search);
  win.__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: surfaces };
}

beforeEach(() => {
  page.ready = true;
  const proto = HTMLDialogElement.prototype as any;
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
  for (const name of ['play', 'pause', 'load'] as const) vi.spyOn(HTMLMediaElement.prototype, name).mockImplementation((() => Promise.resolve()) as any);
  win.getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't', user: { id: 'learner-a' } } }, error: null }) } });
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear();
  for (const key of ['__AVER_RUNTIME_CONFIG__', '__averAuthMeSingleFlight', 'api', 'getSupabase']) delete win[key];
});

/** One reply of the failing request: a thrown fetch, or an HTTP body. */
type Failure = [name: string, reply: () => Response, copy: (fallback: string, refused: string) => string];
const FAILURES: Failure[] = [
  ['mất mạng', () => { throw new TypeError('Failed to fetch'); }, () => NETWORK_ERROR_COPY],
  ['502 không lời', () => new Response('<h1>x</h1>', { status: 502 }), () => SERVER_ERROR_COPY],
  ['câu của máy chủ', () => json({ detail: 'Bài này đang mở ở máy khác.' }, 409), () => 'Bài này đang mở ở máy khác.'],
  ['422 không lời', () => json({ detail: [{ msg: 'x' }] }, 422), (_fallback, refused) => refused],
  ['lỗi tiếng Anh không từ máy chủ', () => { throw new Error('signal timed out'); }, (fallback) => fallback],
];

describe('điền từ', () => {
  const SESSION = '99999999-9999-4999-8999-999999999999';
  const exercises = [{ id: '11111111-1111-4111-8111-111111111111', sentence: 'She is ___ today.', options: ['happy', 'table', 'run', 'blue'], answer: 'happy', source: 'admin_fallback', word: 'happy' }];
  const ack = { attempt_id: '33333333-3333-4333-8333-333333333333', persisted: true, replayed: false, is_correct: true, correct_answer: 'happy', score: 1, srs_updated: false, srs_rating: null };

  async function open(at: 'me' | 'start' | 'resume' | 'attempt' | 'complete', fail: () => Response) {
    openPage('/vocabulary/fill-in', at === 'resume' ? `?session=${SESSION}` : '');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/auth/me')) return at === 'me' ? fail() : json({ d1_enabled: true });
      if (url.endsWith('/attempt')) return at === 'attempt' ? fail() : json(ack);
      if (url.endsWith('/complete')) return at === 'complete' ? fail() : json({});
      if (url.endsWith(`/sessions/${SESSION}`)) return at === 'resume' ? fail() : json({});
      return at === 'start' ? fail() : json({ session_id: SESSION, exercises, total: 1 });
    }));
    win.api = { base: 'https://api.invalid', get: vi.fn() };
    render(<D1ExercisePlayer />);
  }
  const start = async () => fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu phiên mới' }));
  const answer = async () => { await start(); fireEvent.click(await screen.findByRole('button', { name: /^happy/ })); };
  const reads = async (text: string) => { await waitFor(() => expect(document.body.textContent).toContain(text), { timeout: 3000 }); };

  it.each(FAILURES)('mở trang: %s', async (_name, fail, copy) => {
    await open('me', fail);
    await reads(copy('Bạn thử lại nhé.', CLIENT_ERROR_COPY));
  });
  it.each(FAILURES)('mở lại phiên đang dở: %s', async (_name, fail, copy) => {
    await open('resume', fail);
    await reads(`Không khôi phục được phiên: ${copy('Bạn thử lại nhé.', CLIENT_ERROR_COPY)}`);
  });
  it.each(FAILURES)('bắt đầu: %s', async (_name, fail, copy) => {
    await open('start', fail);
    await start();
    await reads(`Không bắt đầu được phiên: ${copy('Bạn thử lại nhé.', CLIENT_ERROR_COPY)}`);
    expect((screen.getByRole('button', { name: 'Bắt đầu phiên mới' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it.each(FAILURES)('lưu một câu: %s', async (_name, fail, copy) => {
    await open('attempt', fail);
    await answer();
    await reads(`Chưa lưu được bài: ${copy('Bạn thử lại nhé.', 'Bạn thử lại nhé.')}`);
    expect(document.body.textContent).not.toContain('tải lại trang');
    expect((screen.getByRole('button', { name: 'Thử lưu lại' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it.each(FAILURES)('tổng kết: %s', async (_name, fail, copy) => {
    await open('complete', fail);
    await answer();
    fireEvent.click(await screen.findByRole('button', { name: /kết quả|tổng kết|Tiếp/i }));
    await reads(`Chưa xác nhận được tổng kết: ${copy('Bạn thử lại nhé.', CLIENT_ERROR_COPY)}`);
  });
});

describe('thẻ từ, trang cũ', () => {
  const card = { id: '11111111-1111-4111-8111-111111111111', headword: 'resilient', definition_vi: 'kiên cường', source_type: 'manual', review: null };
  function open(at: 'cards' | 'review', fail: () => Response) {
    openPage('/vocabulary/flashcards/study', '?stack=auto:due');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (
      url.endsWith('/review') === (at === 'review') ? fail() : json({ stack_id: 'auto:due', cards: [card] }))));
    win.api = { base: 'https://api.invalid' };
    render(<FlashcardStudyPlayer />);
  }
  it.each(FAILURES)('mở bộ thẻ: %s', async (_name, fail, copy) => {
    open('cards', fail);
    expect((await screen.findByRole('alert')).querySelector('p')!.textContent).toBe(copy('Chưa tải được bộ thẻ. Bạn thử lại nhé.', CLIENT_ERROR_COPY));
  });
  it.each(FAILURES)('lưu một đánh giá: %s', async (_name, fail, copy) => {
    open('review', fail);
    await screen.findAllByRole('button', { name: /lật/i });
    await act(async () => {});
    fireEvent.keyDown(document.body, { key: ' ' });
    fireEvent.keyDown(document.body, { key: '3' });
    expect((await screen.findByRole('alert')).querySelector('p')!.textContent).toBe(`Chưa lưu được đánh giá: ${copy('Bạn thử lại nhé.', 'Bạn thử lại nhé.')}`);
    expect((screen.getByRole('button', { name: 'Thử lưu lại' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('bài nghe', () => {
  const questions = [{ q_num: 1, source_item_id: 'item-1', prompt: 'Mai rủ ai?', response_type: 'single_choice', options: { A: 'Cả hai', B: 'Ben' } }];
  const form = (title: string, policy = 'report_only') => ({ scoring_policy: policy, title, programme_id: 'general-listening-practice', listening_lesson_id: 'l1', replay_policy: 'allowed', audio_url: '/a.wav', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions } }] }] });
  /** Errors to throw on the next opens, per form. */
  let failures: Record<string, unknown[]>;
  let api: { getWith: ReturnType<typeof vi.fn>; postWith: ReturnType<typeof vi.fn>; patchWith: ReturnType<typeof vi.fn> };
  const opens = (testId: string) => api.postWith.mock.calls.filter(([url]) => String(url).includes(`/tests/${testId}/attempts`));

  beforeEach(() => {
    failures = {};
    api = {
      postWith: vi.fn(async (url: string) => {
        const testId = /\/tests\/([^/]+)\/attempts/.exec(url)?.[1] ?? '';
        if (failures[testId]?.length) throw failures[testId].shift();
        return { attempt_id: `attempt-${testId}`, answers: [] };
      }),
      getWith: vi.fn(async (url: string) => {
        if (url.endsWith('/guided-state')) return { items: [] };
        const attempt = /\/tests\/attempts\/([^/]+)$/.exec(url);
        if (attempt) return { attempt_id: attempt[1], status: 'in_progress', answers: [] };
        return form(`Bài ${/\/tests\/([^/?]+)/.exec(url)![1]}`, url.includes('/exam?') ? 'graded' : 'report_only');
      }),
      patchWith: vi.fn(async () => ({})),
    };
    win.api = api;
  });
  const openForm = (room: boolean, ...ids: string[]) => {
    openPage('/listening/programmes/form/f1', '', room ? ['listening-practice'] : []);
    return render(<>{(ids.length ? ids : ['f1']).map((id) => <div key={id} data-testid={id}><ProgrammeFormRunner testId={id} embedded={ids.length > 1} active={id === (ids[0] ?? 'f1')} /></div>)}</>);
  };

  it.each([
    ['mất mạng', () => new TypeError('Failed to fetch'), NETWORK_ERROR_COPY],
    ['502', () => http(502), SERVER_ERROR_COPY],
    ['408', () => http(408, 'Máy chủ bận.'), 'Máy chủ bận.'],
    ['429', () => http(429, 'Bạn mở quá nhanh.'), 'Bạn mở quá nhanh.'],
    ['lỗi tiếng Anh không từ máy chủ', () => new Error('signal timed out'), 'Không tải được bài nghe.'],
    ['bị huỷ', () => new DOMException('Aborted', 'AbortError'), 'Không tải được bài nghe.'],
  ] as Array<[string, () => unknown, string]>)('%s: câu cho học viên và có nút thử lại', async (_name, error, copy) => {
    failures.f1 = [error()];
    openForm(false);
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')!.textContent).toBe(copy);
    expect(within(alert).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(within(alert).getByRole('link', { name: 'Về trang Luyện nghe' }).getAttribute('href')).toBe('/listening');
  });

  it.each([400, 401, 403, 404, 409, 410, 422])('%i: chỉ có câu và lối về', async (status) => {
    failures.f1 = [http(status)];
    openForm(false);
    const alert = await screen.findByRole('alert');
    // 1126: a lost session says so; the other refusals share one sentence.
    expect(alert.querySelector('p')!.textContent).toBe(status === 401 ? 'Phiên đăng nhập đã hết hạn. Đăng nhập lại để mở bài.' : CLIENT_ERROR_COPY);
    expect(within(alert).queryByRole('button')).toBeNull();
    expect(within(alert).getByRole('link', { name: 'Về trang Luyện nghe' })).toBeTruthy();
  });

  it('bài không thuộc phần luyện: không có nút thử lại', async () => {
    openForm(false, 'exam');
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')!.textContent).toBe('Bài này không mở được ở đây.');
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('trang chưa tải xong phần dùng chung: thử lại được', async () => {
    page.ready = false;
    openForm(false);
    expect((await screen.findByRole('alert')).querySelector('p')!.textContent).toBe('Trang chưa tải xong.');
    page.ready = true;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Mai rủ ai?')).toBeTruthy();
  });

  it.each([['phòng cũ', false], ['phòng mới', true]])('%s: hỏng hai lần, thử lại thì mở được và lưu được một câu', async (_name, room) => {
    failures.f1 = [new TypeError('Failed to fetch'), http(502)];
    openForm(room);
    const press = async () => {
      const button = await screen.findByRole('button', { name: 'Thử lại' });
      button.focus();
      fireEvent.click(button);
    };
    await press();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(SERVER_ERROR_COPY));
    // The button that had the focus is gone; the learner is still at this message.
    expect(document.activeElement).toBe(screen.getByRole('alert'));
    await press();
    const heading = await screen.findByRole('heading', { name: 'Nghe và trả lời theo mạch' });
    await waitFor(() => expect((screen.getByRole('radio', { name: /Cả hai/ }) as HTMLInputElement).matches(':disabled')).toBe(false));
    if (room) expect(document.activeElement).toBe(heading);
    else expect(document.activeElement?.className).toContain('programme-runner');

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByRole('radio', { name: /Cả hai/ }));
    await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
    const [, body, , options] = api.patchWith.mock.calls[0];
    expect(body).toEqual({ q_num: 1, user_answer: 'A' });
    expect(options.signal.aborted).toBe(false);
    expect(opens('f1')).toHaveLength(3);
  });

  it('mở được ngay từ lần đầu thì tiêu điểm đứng yên', async () => {
    openForm(true);
    await screen.findByText('Mai rủ ai?');
    expect(document.activeElement).toBe(document.body);
  });

  it('hai Part cùng hỏng: thử lại Part này không đụng Part kia', async () => {
    failures.f1 = [new TypeError('Failed to fetch')];
    failures.f2 = [http(502)];
    openForm(false, 'f1', 'f2');
    const first = within(screen.getByTestId('f1'));
    const second = within(screen.getByTestId('f2'));
    fireEvent.click(await first.findByRole('button', { name: 'Thử lại' }));
    expect(await first.findByText('Mai rủ ai?')).toBeTruthy();
    expect((await second.findByRole('alert')).textContent).toContain(SERVER_ERROR_COPY);
    expect([opens('f1').length, opens('f2').length]).toEqual([2, 1]);
  });

  it('đang thử lại mà học viên đã chuyển sang chỗ khác thì không kéo tiêu điểm về', async () => {
    failures.f1 = [http(502)];
    const { container } = openForm(false);
    const elsewhere = container.ownerDocument.body.appendChild(document.createElement('input'));
    const button = await screen.findByRole('button', { name: 'Thử lại' });
    elsewhere.focus();
    fireEvent.click(button);
    await screen.findByText('Mai rủ ai?');
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });
});

describe('bộ từ vựng: câu lỗi dùng chung', () => {
  it.each([
    ['mất mạng', new TypeError('Failed to fetch'), NETWORK_ERROR_COPY],
    ['502 không lời', http(502), SERVER_ERROR_COPY],
    ['câu của máy chủ', http(409, 'Câu này đã lưu.'), 'Câu này đã lưu.'],
    ['422 không lời', http(422), VOCAB_GENERIC_ERROR_MESSAGE],
    ['từ chối có mã mà không lời', Object.assign(http(409), { code: 'busy' }), VOCAB_GENERIC_ERROR_MESSAGE],
    ['lỗi tiếng Anh không từ máy chủ', new Error('signal timed out'), VOCAB_GENERIC_ERROR_MESSAGE],
    ['lỗi trong mã trang', new TypeError("Cannot read properties of null (reading 'x')"), VOCAB_GENERIC_ERROR_MESSAGE],
    ['bị huỷ', Object.assign(new Error('Aborted'), { name: 'AbortError' }), VOCAB_GENERIC_ERROR_MESSAGE],
  ])('%s', (_name, error, copy) => { expect(messageOf(error)).toBe(copy); });
});
