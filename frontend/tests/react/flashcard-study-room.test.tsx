// EXAMDRILL-0073 T001 (G08-T20): flashcards in the practice room behind the
// 'drill' flag. Real FlashcardStudyPlayer and model; transport, auth and
// navigation are synthetic.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';
import { drillSourceLabel } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-room';

const scope = vi.hoisted(() => ({ user: { id: 'learner-a' } as { id: string } | null, status: 'signed-in' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const CARD_A = '11111111-1111-4111-8111-111111111111';
const CARD_B = '22222222-2222-4222-8222-222222222222';
const personal = {
  stack_id: 'auto:due',
  cards: [
    { id: CARD_A, headword: 'resilient', definition_vi: 'kiên cường', example_sentence: 'She is resilient.', context_sentence: 'I am resilient person.', source_type: 'needs_review', review: null },
    { id: CARD_B, headword: 'mitigate', definition_vi: 'giảm nhẹ', source_type: 'grammar_lab_internal', review: null },
  ],
};
const wiki = {
  category: 'environment',
  cards: [
    { slug: 'emission', headword: 'emission', definition_vi: 'khí thải', collocations: ['carbon emission'], synonyms: ['discharge'], antonyms: [], memory_hook: 'e-mission', common_error: 'emition' },
    { slug: 'habitat', headword: 'habitat', definition_vi: 'môi trường sống', collocations: [], synonyms: [], antonyms: [] },
  ],
};
const receipt = (id: string) => ({ vocab_id: id, status: 'success', replayed: false, interval_days: 1, ease_factor: 2.5, review_count: 1, next_review_at: '2026-11-24T00:00:00Z' });

let reviewResponse: (id: string) => Response;
let reviews: { id: string; body: any }[];
let location: { href: string; assign: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn>; pathname: string; search: string };

function setFlag(on: boolean) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: on ? ['drill'] : [] };
}
function openStack(stack: string) {
  location = { href: `https://app.invalid/vocabulary/flashcards/study?stack=${stack}`, assign: vi.fn(), replace: vi.fn(), pathname: '/vocabulary/flashcards/study', search: `?stack=${encodeURIComponent(stack)}` };
  vi.stubGlobal('location', location);
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  scope.user = { id: 'learner-a' }; scope.status = 'signed-in';
  setFlag(true);
  openStack('auto:due');
  reviews = [];
  reviewResponse = (id) => new Response(JSON.stringify(receipt(id)), { status: 200 });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const review = /\/api\/flashcards\/([^/]+)\/review$/.exec(url);
    if (review) { reviews.push({ id: review[1], body: JSON.parse(String(init?.body)) }); return reviewResponse(review[1]); }
    if (url.includes('/api/flashcards/stacks/')) return new Response(JSON.stringify(personal));
    if (url.includes('/api/vocabulary/categories/')) return new Response(JSON.stringify(wiki));
    return new Response('{}', { status: 404 });
  }));
  Object.assign(window, {
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: scope.user ? { access_token: 'tok-1', user: { id: scope.user.id } } : null } }) } }),
    api: { base: 'https://synthetic.invalid' },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).__AVER_RUNTIME_CONFIG__; });

const rate = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) }) as HTMLButtonElement;

/** Makes the next loads of the stack fail with `fail`; `works()` puts the real answer back. */
function failLoad(fail: () => Response | Promise<Response>) {
  const real = globalThis.fetch;
  let broken = true;
  const loads = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (/\/review$/.test(url)) return real(url, init);
    loads();
    return broken ? fail() : real(url, init);
  }));
  return { loads, works: () => { broken = false; } };
}
const english = /failed to fetch|not found|internal|HTTP \d|error/i;

describe('flag on: a stack that does not load', () => {
  it.each([
    ['no network', () => Promise.reject(new TypeError('Failed to fetch')), 'Không kết nối được máy chủ. Bạn kiểm tra mạng rồi thử lại nhé.'],
    ['500 with English text', () => new Response(JSON.stringify({ detail: 'Failed to load the stack.' }), { status: 500 }), 'Máy chủ đang gặp sự cố, bạn thử lại sau ít phút.'],
    ['another 4xx', () => new Response(JSON.stringify({ detail: 'Bad stack error' }), { status: 422 }), 'Chưa tải được bộ thẻ. Bạn thử lại nhé.'],
    ['an answer of the wrong shape', () => new Response('{}'), 'Chưa tải được bộ thẻ. Bạn thử lại nhé.'],
  ])('%s: says so in Vietnamese and "Tải lại" loads it again', async (_name, fail, copy) => {
    const load = failLoad(fail as () => Response);
    render(<FlashcardStudyPlayer />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(copy);
    expect(alert.textContent).not.toMatch(english);
    expect(within(alert).getByRole('link', { name: 'Chọn bộ khác' })).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(load.loads).toHaveBeenCalledTimes(2));
    // Still failing: the way out is still there. Then it works.
    load.works();
    fireEvent.click(await screen.findByRole('button', { name: 'Tải lại' }));
    await screen.findByText(/Thẻ 1 trên 2/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['auto:due', 'wiki:environment'])('404 on %s: the set is gone, so there is no "Tải lại"', async (raw) => {
    openStack(raw);
    failLoad(() => new Response(JSON.stringify({ detail: 'Stack not found.' }), { status: 404 }));
    render(<FlashcardStudyPlayer />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Bộ thẻ này không tồn tại.');
    expect(alert.textContent).not.toMatch(english);
    expect(within(alert).queryByRole('button', { name: 'Tải lại' })).toBeNull();
    expect(within(alert).getByRole('link', { name: 'Chọn bộ khác' })).toBeTruthy();
  });

  it('a wrong link has no "Tải lại" either', async () => {
    openStack('nonsense');
    render(<FlashcardStudyPlayer />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Liên kết này bị thiếu hoặc không đúng. Bạn chọn bộ thẻ khác nhé.');
    expect(within(alert).queryByRole('button', { name: 'Tải lại' })).toBeNull();
    expect(within(alert).getByRole('link', { name: 'Chọn bộ khác' })).toBeTruthy();
  });
});

describe('flag on: personal stack', () => {
  it('rates only after the card was turned, by button or number key', async () => {
    const view = render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    expect(view.container.querySelector('[data-exam-room]')?.getAttribute('data-surface')).toBe('drill');
    // CR #2597: the room sits in the av2 root with the font variables (LegacyRoomRoot).
    expect(view.container.querySelector('[data-exam-room]')?.closest('.av2-root.av2-font-test[data-legacy-room-root]')).not.toBeNull();
    expect(screen.getByText('Lật thẻ để chấm mức nhớ.')).toBeTruthy();
    for (const name of ['Chưa nhớ', 'Khó nhớ', 'Nhớ', 'Rất dễ']) expect(rate(name).disabled).toBe(true);
    fireEvent.click(rate('Nhớ'));
    fireEvent.keyDown(document.body, { key: '3' });
    await act(async () => {});
    expect(reviews).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    expect(screen.queryByText('Lật thẻ để chấm mức nhớ.')).toBeNull();
    // FR-015: the turn is announced politely.
    expect(screen.getByText('Mặt sau của thẻ resilient').getAttribute('aria-live')).toBe('polite');
    // Turning back to the front does not lock rating again.
    fireEvent.click(screen.getByRole('button', { name: 'Xem mặt từ' }));
    expect(rate('Nhớ').disabled).toBe(false);
    fireEvent.click(rate('Nhớ'));
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(reviews).toEqual([{ id: CARD_A, body: { rating: 'good', client_review_id: expect.any(String) } }]);
    // The next card starts on its front, rating locked.
    expect(screen.getByRole('button', { name: 'Lật thẻ' })).toBeTruthy();
    expect(rate('Rất dễ').disabled).toBe(true);
    fireEvent.keyDown(document.body, { key: ' ' });
    fireEvent.keyDown(document.body, { key: '4' });
    await screen.findByText(/Xong 2 thẻ\. Hôm nay không còn thẻ đến hạn\./);
    expect(reviews.map((r) => r.body.rating)).toEqual(['good', 'easy']);
    expect(screen.getByText('Nhớ').closest('div')?.textContent).toContain('1 thẻ');
  });

  it('on a phone the count is its own line, not the end of a title the bar cuts', async () => {
    vi.stubGlobal('innerWidth', 390);
    const view = render(<FlashcardStudyPlayer />);
    expect((await screen.findByText('Thẻ 1 trên 2')).closest('header')).toBeNull();
    expect(view.container.querySelector('[data-legacy-room-root] header')!.textContent).not.toContain('Thẻ 1');
  });

  it('the word can be heard before the card is turned, and listening does not turn it', async () => {
    const play = vi.fn(async () => undefined);
    vi.stubGlobal('Audio', class { play = play; pause() {} });
    personal.cards[0] = { ...personal.cards[0], audio_headword: 'https://cdn.invalid/resilient.mp3' } as any;
    try {
      render(<FlashcardStudyPlayer />);
      fireEvent.click(await screen.findByRole('button', { name: 'Nghe phát âm resilient' }));
      expect(play).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Lật thẻ' })).toBeTruthy();
      expect(rate('Nhớ').disabled).toBe(true);
    } finally {
      delete (personal.cards[0] as any).audio_headword;
    }
  });

  it('shows a source name or "Từ vựng cá nhân", never the internal code; the back scrolls inside', async () => {
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    const back = screen.getByRole('region', { name: /Mặt sau của thẻ resilient/ });
    expect(back.getAttribute('tabindex')).toBe('0');
    expect(back.textContent).toContain('Cần ôn · Chưa học');
    expect(drillSourceLabel('grammar_lab_internal')).toBe('Từ vựng cá nhân');
    expect(drillSourceLabel('toString')).toBe('Từ vựng cá nhân');
    // CR #2597 nit: the old av-modal is portalled out of the av2 root, so base.css leaves its title alone.
    fireEvent.click(screen.getByRole('button', { name: 'Xem câu gốc' }));
    const source = await screen.findByRole('dialog', { name: 'Câu gốc của bạn' });
    expect(source.closest('.av2-root')).toBeNull();
    expect(source.parentElement?.parentElement).toBe(document.body);
  });

  it('a failed save says what to do in words and retries with the same client_review_id', async () => {
    reviewResponse = () => new Response(JSON.stringify({ detail: 'database timeout' }), { status: 500 });
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Khó nhớ'));
    await screen.findByText('Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.');
    expect(document.body.textContent).not.toMatch(/HTTP 5\d\d|database timeout/);
    reviewResponse = (id) => new Response(JSON.stringify(receipt(id)), { status: 200 });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(reviews).toHaveLength(2);
    expect(reviews[1].body).toEqual(reviews[0].body);
  });

  // D-732 / FLASHCARD-ROOM-SAVE-FAILED-COPY-1
  describe('the bar while a rating is not saved', () => {
    const bar = () => document.querySelector('[data-tone]')!.textContent;
    const retryButtons = () => screen.queryAllByRole('button', { name: 'Thử lưu lại' });
    async function rateOnce(response: typeof reviewResponse) {
      reviewResponse = response;
      render(<FlashcardStudyPlayer />);
      await screen.findByText(/Thẻ 1 trên 2/);
      fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
      fireEvent.click(rate('Khó nhớ'));
    }
    const down = () => new Response('{}', { status: 500 });

    it('failed: "Chưa lưu được." with one retry button, on the card; retry saves', async () => {
      await rateOnce(down);
      await screen.findByText('Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.');
      expect(bar()).toBe('Chưa lưu được.');
      expect(retryButtons()).toHaveLength(1);

      let answer!: (response: Response) => void;
      reviewResponse = () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response;
      fireEvent.click(retryButtons()[0]);
      await waitFor(() => expect(reviews).toHaveLength(2));
      expect(bar()).toBe('Đang lưu…');
      expect(retryButtons()).toHaveLength(0);
      await act(async () => { answer(new Response(JSON.stringify(receipt(CARD_A)))); });
      await screen.findByText(/Thẻ 2 trên 2/);
      expect(bar()).toBe('');
    });

    it('session expired: still "đang thử lại", because signing in sends it again', async () => {
      await rateOnce(() => new Response('{}', { status: 401 }));
      await waitFor(() => expect(bar()).toBe('Chưa lưu được, đang thử lại'));
      expect(retryButtons().length).toBeLessThanOrEqual(1);
    });

    it('no save code could be made: nothing is waiting, so the bar stays empty', async () => {
      vi.stubGlobal('crypto', {});
      await rateOnce(down);
      await screen.findByText('Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.');
      expect(reviews).toHaveLength(0);
      expect(bar()).toBe('');
      expect(retryButtons()).toHaveLength(0);
    });
  });

  it('while a rating is unsaved the number keys send nothing; only the retry goes, with the same id', async () => {
    reviewResponse = () => new Response('{}', { status: 500 });
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    // The key listener is added in an effect, after the text is already on the page.
    await act(async () => {});
    fireEvent.keyDown(document.body, { key: ' ' });
    fireEvent.keyDown(document.body, { key: '1' });
    await screen.findByRole('button', { name: 'Thử lưu lại' });
    for (const key of ['1', '2', '3', '4']) fireEvent.keyDown(document.body, { key });
    await act(async () => {});
    expect(reviews).toHaveLength(1);
    reviewResponse = (id) => new Response(JSON.stringify(receipt(id)), { status: 200 });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(reviews.map((r) => r.body)).toEqual([reviews[0].body, reviews[0].body]);
    // The next card is rated by key as usual.
    await act(async () => {});
    fireEvent.keyDown(document.body, { key: ' ' });
    fireEvent.keyDown(document.body, { key: '3' });
    await screen.findByText(/Xong 2 thẻ/);
    expect(reviews).toHaveLength(3);
  });

  it('Thoát with an unsaved rating asks with the count; with nothing unsaved it leaves at once', async () => {
    reviewResponse = () => new Response('{}', { status: 503 });
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/vocabulary/flashcards'));
    location.assign.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Chưa nhớ'));
    await screen.findByText('Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.');
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    expect(await screen.findByText(/Còn 1 câu chưa lưu/)).toBeTruthy();
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('a 401 after the stack loaded opens the sign-in box and keeps the pending rating', async () => {
    reviewResponse = () => new Response('{}', { status: 401 });
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Nhớ'));
    const box = (await screen.findByText('Phiên đăng nhập đã hết hạn')).closest('dialog')!;
    expect(location.replace).not.toHaveBeenCalled();
    expect(within(box).queryByRole('link', { name: 'Đăng nhập lại' })).toBeNull();
    const sent = reviews.length;
    reviewResponse = (id) => new Response(JSON.stringify(receipt(id)), { status: 200 });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(reviews[sent].body).toEqual(reviews[0].body);
  });

  it('a review the server keeps refusing with 401 is not retried in a loop while still signed in (Codex P1)', async () => {
    reviewResponse = () => new Response('{}', { status: 401 });
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Nhớ'));
    await screen.findByText('Phiên đăng nhập đã hết hạn');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(reviews).toHaveLength(1);
    await act(async () => { window.dispatchEvent(new Event('focus')); await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(reviews).toHaveLength(2);
    expect(screen.getByText('Phiên đăng nhập đã hết hạn')).toBeTruthy();
    expect(reviews[1].body).toEqual(reviews[0].body);
  });

  it('a pending rating, failed or still sending, guards reload (Codex P2)', async () => {
    let release: () => void = () => {};
    reviewResponse = () => new Response('{}', { status: 503 });
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    const reload = () => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
    expect(reload()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Khó nhớ'));
    await screen.findByText('Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.');
    expect(reload()).toBe(true);
    reviewResponse = (id) => { const done = new Response(JSON.stringify(receipt(id)), { status: 200 }); return new Promise<Response>((resolve) => { release = () => resolve(done); }) as unknown as Response; };
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await waitFor(() => expect(reviews).toHaveLength(2));
    expect(reload()).toBe(true);
    await act(async () => { release(); });
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(reload()).toBe(false);
  });

  it('signed out before the stack loads still goes to /login?next=', async () => {
    scope.status = 'signed-out'; scope.user = null;
    render(<FlashcardStudyPlayer />);
    await waitFor(() => expect(location.replace).toHaveBeenCalledWith(`/login?next=${encodeURIComponent('/vocabulary/flashcards/study?stack=auto%3Adue')}`));
  });
});

// D-1446 / FLASHCARD-ROOM-RECONNECT-SEND-1 (0066 FR-014)
describe('flag on: the network comes back', () => {
  const NETWORK = 'Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.';
  const SAVED = /Bài của bạn đã được lưu/;
  const down = () => new Response('{}', { status: 500 });
  const lost = () => { throw new TypeError('Failed to fetch'); };
  const accepted = (id: string) => new Response(JSON.stringify(receipt(id)));
  const offline = () => act(() => { window.dispatchEvent(new Event('offline')); });
  const online = () => act(async () => { window.dispatchEvent(new Event('online')); });
  const later = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  const strip = () => document.querySelector('[data-connection-banner]')?.textContent?.replace(/^Cảnh báo/, '') ?? '';
  const turnAndRate = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Khó nhớ'));
  };
  /** The next review waits for the returned function to answer it. */
  const hold = () => {
    let answer!: (response: Response) => void;
    reviewResponse = () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response;
    return (response: Response) => act(async () => { answer(response); });
  };
  const open = async () => { render(<FlashcardStudyPlayer />); await screen.findByText(/Thẻ 1 trên 2/); };

  it('sends the unsaved rating once, with its own id, and goes to the next card', async () => {
    await open();
    offline();
    expect(strip()).toBe('Mất kết nối mạng. Đánh giá sẽ được lưu khi có mạng, rồi bạn học tiếp.');
    reviewResponse = lost;
    turnAndRate();
    await screen.findByText(NETWORK);
    reviewResponse = accepted;
    await online();
    await screen.findByText(/Thẻ 2 trên 2/);
    await later();
    expect(reviews).toHaveLength(2);
    expect(reviews[1]).toEqual(reviews[0]);
    await waitFor(() => expect(strip()).toMatch(SAVED));
  });

  it('while a rating is on its way: waits for it, and sends nothing more when it is saved', async () => {
    await open();
    offline();
    const answer = hold();
    turnAndRate();
    await waitFor(() => expect(reviews).toHaveLength(1));
    await online();
    await later();
    expect(reviews).toHaveLength(1);
    // Not said before the server has answered.
    expect(strip()).not.toMatch(SAVED);
    await answer(accepted(CARD_A));
    await screen.findByText(/Thẻ 2 trên 2/);
    await waitFor(() => expect(strip()).toMatch(SAVED));
    // That event is used up: a failure on the next card is not sent again by itself.
    reviewResponse = down;
    turnAndRate();
    await screen.findByText(NETWORK);
    await later();
    expect(reviews).toHaveLength(2);
  });

  it('while a rating is on its way: when that one fails it goes again exactly once', async () => {
    await open();
    offline();
    const answer = hold();
    turnAndRate();
    await waitFor(() => expect(reviews).toHaveLength(1));
    await online();
    reviewResponse = down;
    await answer(down());
    await waitFor(() => expect(reviews).toHaveLength(2));
    await screen.findByText(NETWORK);
    await later();
    expect(reviews).toHaveLength(2);
    expect(reviews[1]).toEqual(reviews[0]);
  });

  it('a resend that fails stops there; the strip never says saved; the next reconnect or the button sends again', async () => {
    await open();
    offline();
    reviewResponse = down;
    turnAndRate();
    await screen.findByText(NETWORK);
    await online();
    await later();
    expect(reviews).toHaveLength(2);
    expect(strip()).toBe('Đã có mạng lại nhưng chưa lưu được đánh giá. Bấm “Thử lưu lại” trên thẻ.');
    expect(document.querySelector('[data-tone]')!.textContent).toBe('Chưa lưu được.');
    offline();
    expect(strip()).toMatch(/^Mất kết nối mạng\./);
    await online();
    await later();
    expect(reviews).toHaveLength(3);
    reviewResponse = accepted;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    await screen.findByText(/Thẻ 2 trên 2/);
    await waitFor(() => expect(strip()).toMatch(SAVED));
    expect(new Set(reviews.map((review) => review.body.client_review_id)).size).toBe(1);
  });

  it('with nothing waiting it owes nothing: a later 500 is not sent again by itself', async () => {
    await open();
    offline();
    await online();
    reviewResponse = down;
    turnAndRate();
    await screen.findByText(NETWORK);
    await later();
    expect(reviews).toHaveLength(1);
  });

  it.each(['button first', 'network first'])('the button and the network in the same moment send one command (%s)', async (order) => {
    await open();
    reviewResponse = down;
    turnAndRate();
    await screen.findByText(NETWORK);
    const answer = hold();
    const steps = [
      () => screen.getByRole('button', { name: 'Thử lưu lại' }).click(),
      () => { window.dispatchEvent(new Event('online')); },
    ];
    await act(async () => { (order === 'button first' ? steps : steps.reverse()).forEach((step) => step()); });
    await waitFor(() => expect(reviews).toHaveLength(2));
    await answer(accepted(CARD_A));
    await screen.findByText(/Thẻ 2 trên 2/);
    await later();
    expect(reviews).toHaveLength(2);
  });

  it('two number keys in the same moment send one rating', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    const answer = hold();
    await act(async () => {
      for (const key of ['1', '4']) document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    await later();
    expect(reviews.map((review) => review.body.rating)).toEqual(['again']);
    await answer(accepted(CARD_A));
  });

  const answered = (status: number, detail: unknown) => () => new Response(JSON.stringify({ detail }), { status });
  it.each([
    ['gone', answered(404, 'x'), 'Từ này không còn trong sổ từ của bạn.'],
    ['refused', answered(422, 'x'), 'Máy chủ không nhận đánh giá này.'],
    ['quota', answered(429, { error: 'rate_limit_exceeded', exercise_type: 'FLASHCARD' }), /Bạn đã dùng hết lượt ôn hôm nay/],
  ])('%s: never sent again by itself, and the strip does not say it was saved', async (_name, fail, copy) => {
    await open();
    offline();
    reviewResponse = lost;
    turnAndRate();
    await screen.findByText(NETWORK);
    reviewResponse = fail;
    await online();
    await screen.findByText(copy);
    expect(reviews).toHaveLength(2);
    await waitFor(() => expect(strip()).toBe('Đã kết nối lại.'));
    offline();
    await online();
    await later();
    expect(reviews).toHaveLength(2);
    expect(strip()).not.toMatch(SAVED);
  });

  it('skipping the refused card does not turn the strip into "saved"', async () => {
    await open();
    offline();
    reviewResponse = lost;
    turnAndRate();
    await screen.findByText(NETWORK);
    reviewResponse = answered(422, 'x');
    await online();
    fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua thẻ này' }));
    await screen.findByText(/Thẻ 1 trên 1/);
    await waitFor(() => expect(strip()).toBe('Đã kết nối lại.'));
    // The next strip starts over: this rating is saved, so it says so.
    offline();
    const answer = hold();
    turnAndRate();
    await waitFor(() => expect(reviews).toHaveLength(3));
    await online();
    await answer(accepted(CARD_B));
    await waitFor(() => expect(strip()).toMatch(SAVED));
  });

  it('an expired session keeps its own way back: one send for one event', async () => {
    await open();
    reviewResponse = () => new Response('{}', { status: 401 });
    turnAndRate();
    await screen.findByText('Phiên đăng nhập đã hết hạn');
    expect(reviews).toHaveLength(1);
    await online();
    await later();
    expect(reviews).toHaveLength(2);
    reviewResponse = accepted;
    await online();
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(reviews).toHaveLength(3);
  });

  it('a public set keeps the shared words', async () => {
    openStack('wiki:environment');
    await open();
    offline();
    expect(strip()).toBe('Mất kết nối mạng. Bạn vẫn có thể làm tiếp; bài sẽ được lưu khi có mạng.');
  });

  it('the summary keeps the shared words', async () => {
    await open();
    turnAndRate();
    await screen.findByText(/Thẻ 2 trên 2/);
    turnAndRate();
    await screen.findByRole('heading', { name: /^Xong 2 thẻ/ });
    offline();
    expect(strip()).toBe('Mất kết nối mạng. Bạn vẫn có thể làm tiếp; bài sẽ được lưu khi có mạng.');
  });
});

describe('flag on: a rating the server does not take', () => {
  const GONE = 'Từ này không còn trong sổ từ của bạn.';
  const QUOTA = 'Bạn đã dùng hết lượt ôn hôm nay. Đánh giá thẻ này chưa được lưu; các đánh giá trước đó đã lưu. Lượt mới có từ 0 giờ.';
  const REFUSED = 'Máy chủ không nhận đánh giá này.';
  const NETWORK = 'Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.';
  const answer = (status: number, detail: unknown) => () => new Response(JSON.stringify({ detail }), { status });
  const gone = answer(404, 'Vocabulary entry not found.');
  const refused = answer(422, 'Unprocessable error');
  const limit = (exercise_type: string) => answer(429, { error: 'rate_limit_exceeded', message: 'Daily limit of 500 flashcard reviews reached.', exercise_type });
  const accepted = (id: string) => new Response(JSON.stringify(receipt(id)), { status: 200 });
  const turnAndRate = (name = 'Nhớ') => {
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate(name));
  };
  const serveCards = (count: number) => {
    const real = globalThis.fetch;
    const cards = Array.from({ length: count }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, headword: `word-${i + 1}`, definition_vi: 'nghĩa', source_type: 'manual', review: null }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (
      url.includes('/api/flashcards/stacks/') ? new Response(JSON.stringify({ stack_id: 'auto:due', cards })) : real(url, init)
    )));
  };
  const leaveAsks = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it.each([
    ['no network', () => { throw new TypeError('Failed to fetch'); }, NETWORK, true, false],
    ['404', gone, GONE, false, true],
    ['no reviews left today', limit('FLASHCARD'), QUOTA, false, false],
    ['429 for another reason', answer(429, 'Too many requests error'), NETWORK, true, false],
    ['429 for another limit', limit('D1'), NETWORK, true, false],
    ['another 4xx', refused, REFUSED, true, true],
    ['a receipt of the wrong shape', () => new Response('{}'), NETWORK, true, false],
  ])('%s: the right words and the right way on', async (_name, fail, copy, retry, skip) => {
    reviewResponse = fail as () => Response;
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    turnAndRate();
    await screen.findByText(copy);
    expect(document.body.textContent).not.toMatch(/failed to fetch|not found|HTTP \d|error|daily limit|too many/i);
    expect(Boolean(screen.queryByRole('button', { name: 'Thử lưu lại' }))).toBe(retry);
    expect(Boolean(screen.queryByRole('button', { name: 'Bỏ qua thẻ này' }))).toBe(skip);
    // The bar says "Chưa lưu được." only when sending again is the way on; the room never sends again by itself here.
    expect(document.querySelector('[data-tone]')!.textContent).toBe(retry && !skip ? 'Chưa lưu được.' : '');
    expect(screen.queryByText(/đang thử lại/)).toBeNull();
    // Whatever the reason, neither a button nor a number key sends another rating.
    for (const name of ['Chưa nhớ', 'Khó nhớ', 'Nhớ', 'Rất dễ']) expect(rate(name).disabled).toBe(true);
    for (const key of ['1', '2', '3', '4']) fireEvent.keyDown(document.body, { key });
    await act(async () => {});
    expect(reviews).toHaveLength(1);
  });

  it('after a skip the next card must be turned before it is rated, and the end counts what is left', async () => {
    reviewResponse = (id) => (id === CARD_A ? gone() : accepted(id));
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    turnAndRate();
    fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua thẻ này' }));
    await screen.findByText(/Thẻ 1 trên 1/);
    expect(screen.queryByText(GONE)).toBeNull();
    expect(rate('Nhớ').disabled).toBe(true);
    fireEvent.keyDown(document.body, { key: '3' });
    await act(async () => {});
    expect(reviews).toHaveLength(1);
    turnAndRate();
    await screen.findByText('Xong 1 thẻ. Hôm nay không còn thẻ đến hạn.');
    expect(reviews.map((r) => r.id)).toEqual([CARD_A, CARD_B]);
  });

  it('skipping the last card goes to the summary', async () => {
    reviewResponse = (id) => (id === CARD_B ? gone() : accepted(id));
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    turnAndRate('Khó nhớ');
    await screen.findByText(/Thẻ 2 trên 2/);
    turnAndRate();
    fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua thẻ này' }));
    await screen.findByText('Xong 1 thẻ. Hôm nay không còn thẻ đến hạn.');
    expect(screen.getByText('Khó nhớ').parentElement?.textContent).toContain('1 thẻ');
  });

  it.each([['404: the word is no longer due', gone, 40], ['another 4xx: the card is still due', refused, 41]])(
    '60 due cards, one skipped after a %s', async (_name, fail, left) => {
      serveCards(60);
      let first = true;
      reviewResponse = (id) => { if (first) { first = false; return fail(); } return accepted(id); };
      render(<FlashcardStudyPlayer />);
      await screen.findByText(/Thẻ 1 trên 20/);
      turnAndRate();
      fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua thẻ này' }));
      for (let i = 1; i <= 19; i += 1) {
        await screen.findByText(new RegExp(`Thẻ ${i} trên 19`));
        turnAndRate();
      }
      await screen.findByText(`Xong 19 thẻ. Còn ${left} thẻ đến hạn hôm nay.`);
    });

  it('a stack of one deleted word ends on the empty screen, with nothing said to be left', async () => {
    serveCards(1);
    reviewResponse = gone;
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 1/);
    turnAndRate();
    fireEvent.click(await screen.findByRole('button', { name: 'Bỏ qua thẻ này' }));
    await screen.findByRole('heading', { name: 'Chưa có thẻ để học' });
    expect(document.body.textContent).not.toMatch(/còn \d+ thẻ/i);
  });

  it('no reviews left: the bar does not say "Chưa lưu" and leaving does not ask', async () => {
    reviewResponse = limit('FLASHCARD');
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    turnAndRate();
    await screen.findByText(QUOTA);
    expect(screen.queryByText(/^Chưa lưu/)).toBeNull();
    expect(leaveAsks()).toBe(false);
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Chọn bộ khác' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Thoát/ }));
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/vocabulary/flashcards'));
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(0);
  });

  it('signed in again, then refused: the sign-in box closes and the reason shows', async () => {
    reviewResponse = answer(401, 'expired');
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    turnAndRate();
    await waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
    reviewResponse = gone;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await screen.findByText(GONE);
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
  });
});

describe('flag on: public stack', () => {
  it('locks both marks until the card is turned; the long back keeps the marks in view', async () => {
    openStack('wiki:environment');
    scope.status = 'signed-out'; scope.user = null;
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    expect(rate('Cần ôn').disabled).toBe(true);
    expect(rate('Tự đánh giá nhớ').disabled).toBe(true);
    fireEvent.keyDown(document.body, { key: '1' });
    expect(screen.getByText(/Thẻ 1 trên 2/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /emission. Lật thẻ/ }));
    const back = screen.getByRole('region', { name: /Mặt sau của thẻ emission/ });
    expect(back.textContent).toContain('carbon emission');
    expect(back.textContent).toContain('e-mission');
    fireEvent.click(rate('Cần ôn'));
    await screen.findByText(/Thẻ 2 trên 2/);
    expect(screen.queryByText('Phiên đăng nhập đã hết hạn')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    fireEvent.click(rate('Tự đánh giá nhớ'));
    // FR-007: counts by mark in words, the device note as today.
    await screen.findByText(/Xong bộ thẻ: 2 thẻ/);
    expect(screen.getByText('Đánh dấu đã được lưu trên thiết bị này.')).toBeTruthy();
    expect(screen.getByText('Cần ôn').closest('div')?.textContent).toBe('Cần ôn1 thẻ');
    expect(screen.getByText('Tự đánh giá nhớ').closest('div')?.textContent).toBe('Tự đánh giá nhớ1 thẻ');
    expect(screen.getByRole('button', { name: 'Học lại' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Chọn bộ khác' }).getAttribute('href')).toBeTruthy();
  });
});

describe('flag off: the page as today', () => {
  it('keeps its own load error: the server text, no "Tải lại"', async () => {
    setFlag(false);
    failLoad(() => new Response(JSON.stringify({ detail: 'Bộ thẻ này không tồn tại.' }), { status: 404 }));
    render(<FlashcardStudyPlayer />);
    expect((await screen.findByRole('alert')).textContent).toContain('Bộ thẻ này không tồn tại.');
    expect(screen.queryByRole('button', { name: 'Tải lại' })).toBeNull();
  });

  it('keeps its own words when the server does not take a rating, and no skip', async () => {
    setFlag(false);
    reviewResponse = () => new Response(JSON.stringify({ detail: 'Từ này không còn trong sổ từ của bạn.' }), { status: 404 });
    render(<FlashcardStudyPlayer />);
    await screen.findAllByText('resilient');
    // The button, not the key: the key listener is attached after the card is drawn, so a key sent at once can be lost.
    fireEvent.click(rate('Nhớ'));
    await screen.findByText(/Chưa lưu được đánh giá: Từ này không còn trong sổ từ của bạn\./);
    expect(screen.queryByRole('button', { name: 'Bỏ qua thẻ này' })).toBeNull();
  });

  it('renders the old player; rating is not gated by the flip', async () => {
    setFlag(false);
    const view = render(<FlashcardStudyPlayer />);
    await screen.findByText('1 / 2');
    expect(view.container.querySelector('[data-exam-room]')).toBeNull();
    expect(view.container.querySelector('.fcs-actions')).not.toBeNull();
    for (const name of ['Chưa nhớ', 'Khó nhớ', 'Nhớ', 'Rất dễ']) expect(rate(name)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Nhớ/ }));
    await screen.findByText('2 / 2');
    expect(reviews).toHaveLength(1);
  });

  it('after the last card the summary says "Hoàn thành phiên ôn" (D-437)', async () => {
    setFlag(false);
    render(<FlashcardStudyPlayer />);
    await screen.findByText('1 / 2');
    fireEvent.click(screen.getByRole('button', { name: /^Nhớ/ }));
    await screen.findByText('2 / 2');
    fireEvent.click(screen.getByRole('button', { name: /^Nhớ/ }));
    expect(await screen.findByText('Hoàn thành phiên ôn')).toBeTruthy();
    expect(screen.getByText('Xong 2 thẻ. Hôm nay không còn thẻ đến hạn.')).toBeTruthy();
    expect(screen.queryByText(/session complete/i)).toBeNull();
    expect(reviews).toHaveLength(2);
  });
});

it('the room hides the page header and site bar while shown and gives them back', async () => {
  // components.css gives the site bar `display: block`, which beats `hidden`.
  const css = document.createElement('style');
  css.textContent = 'aver-chrome { display: block; } .fcs-header { display: flex; }';
  document.head.append(css);
  const chrome = document.createElement('aver-chrome');
  const header = document.createElement('header');
  header.className = 'fcs-header';
  header.style.display = 'grid';
  document.body.prepend(chrome, header);
  const view = render(<FlashcardStudyPlayer />);
  await screen.findByText(/Thẻ 1 trên 2/);
  expect(chrome.hidden).toBe(true);
  expect(header.hidden).toBe(true);
  expect(getComputedStyle(chrome).display).toBe('none');
  expect(getComputedStyle(header).display).toBe('none');
  view.unmount();
  expect(chrome.hidden).toBe(false);
  expect(header.hidden).toBe(false);
  expect(getComputedStyle(chrome).display).toBe('block');
  expect(chrome.style.display).toBe('');
  expect(header.style.display).toBe('grid');
  chrome.remove(); header.remove(); css.remove();
});

it.each([true, false])('manual card shows saved-word context copy in source modal (drill=%s)', async (drillOn) => {
  setFlag(drillOn);
  const manualStack = {
    stack_id: 'auto:due',
    cards: [
      {
        id: CARD_A,
        headword: 'mitigate',
        definition_vi: 'giảm nhẹ',
        example_sentence: 'Trees mitigate urban heat.',
        context_sentence: 'Policies mitigate carbon emissions.',
        source_type: 'manual',
        review: null,
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/api/flashcards/stacks/')) return new Response(JSON.stringify(manualStack));
    return new Response('{}', { status: 404 });
  }));

  render(<FlashcardStudyPlayer />);
  fireEvent.click(await screen.findByRole('button', { name: drillOn ? 'Lật thẻ' : 'Lật thẻ xem nghĩa' }));
  fireEvent.click(screen.getByRole('button', { name: 'Xem câu gốc' }));

  const dialog = await screen.findByRole('dialog', { name: 'Câu bạn đã lưu' });
  expect(within(dialog).getByText('Ngữ cảnh cá nhân')).toBeTruthy();
  expect(within(dialog).getByText('Policies mitigate carbon emissions.')).toBeTruthy();
  expect(
    within(dialog).getByText('Câu được lưu cùng từ này. Nếu câu đến từ bài nói của bạn, câu có thể còn lỗi ngữ pháp.'),
  ).toBeTruthy();
  expect(dialog.textContent).not.toContain('chép lại từ bài nói');
});

it.each([true, false])('an example and a saved sentence show bold words, not ** marks (drill=%s)', async (drillOn) => {
  setFlag(drillOn);
  const stack = { stack_id: 'auto:due', cards: [{
    id: CARD_A, headword: 'mitigate', definition_vi: 'giảm nhẹ', example_sentence: 'Trees **mitigate** urban heat.',
    context_sentence: 'Policies mitigate **carbon emissions**.', source_type: 'manual', review: null,
  }] };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('/api/flashcards/stacks/')
    ? new Response(JSON.stringify(stack)) : new Response('{}', { status: 404 }))));
  render(<FlashcardStudyPlayer />);
  fireEvent.click(await screen.findByRole('button', { name: drillOn ? 'Lật thẻ' : 'Lật thẻ xem nghĩa' }));
  expect(screen.getByText('mitigate', { selector: 'p strong' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Xem câu gốc' }));
  const dialog = await screen.findByRole('dialog', { name: 'Câu bạn đã lưu' });
  expect(within(dialog).getByText('carbon emissions').tagName).toBe('STRONG');
  expect(document.body.textContent).not.toContain('**');
});
