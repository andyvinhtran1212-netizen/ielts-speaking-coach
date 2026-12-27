import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';

const scope = vi.hoisted(() => ({ user: { id: 'learner-460' } as { id: string } | null, status: 'signed-in' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const makeCard = (idx: number) => ({
  id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
  headword: `word-${idx + 1}`,
  definition_vi: `nghia-${idx + 1}`,
  source_type: 'manual',
  review: null,
});

const receipt = (id: string) => ({
  vocab_id: id,
  status: 'success',
  replayed: false,
  interval_days: 2,
  ease_factor: 2.5,
  review_count: 1,
  next_review_at: '2026-12-24T05:00:00Z',
});

let stackCalls: number;
let stackResponder: (callNo: number) => Response | Promise<Response>;
let locationMock: { href: string; assign: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn>; pathname: string; search: string };

function setFlag(on: boolean) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: on ? ['drill'] : [] };
}

function openStack(stack: string) {
  locationMock = {
    href: `https://app.invalid/vocabulary/flashcards/study?stack=${encodeURIComponent(stack)}`,
    assign: vi.fn(),
    replace: vi.fn(),
    pathname: '/vocabulary/flashcards/study',
    search: `?stack=${encodeURIComponent(stack)}`,
  };
  vi.stubGlobal('location', locationMock);
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  scope.user = { id: 'learner-460' };
  scope.status = 'signed-in';
  stackCalls = 0;
  stackResponder = () => new Response(JSON.stringify({ stack_id: 'auto:due', cards: [] }), { status: 200 });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const review = /\/api\/flashcards\/([^/]+)\/review$/.exec(url);
    if (review) return new Response(JSON.stringify(receipt(review[1])), { status: 200 });
    if (url.includes('/api/flashcards/stacks/')) {
      stackCalls += 1;
      return stackResponder(stackCalls);
    }
    return new Response('{}', { status: 404 });
  }));
  Object.assign(window, {
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: { session: scope.user ? { access_token: 'tok-460', user: { id: scope.user.id } } : null },
        }),
      },
    }),
    api: { base: 'https://synthetic.invalid' },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

async function rateAll(count: number, drillOn: boolean, againCount: number) {
  for (let i = 0; i < count; i += 1) {
    if (drillOn) {
      fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ' }));
    }
    const label = i < againCount ? /^Chưa nhớ/ : /^Nhớ/;
    fireEvent.click(screen.getByRole('button', { name: label }));
    if (i < count - 1) {
      if (drillOn) await screen.findByText(new RegExp(`Thẻ ${i + 2} trên ${count}`));
      else await screen.findByText(`${i + 2} / ${count}`);
    }
  }
}

describe.each([false, true])('auto:due batch of 20 (drill=%s)', (drillOn) => {
  it('45 cards with 3 Again shows 28 remaining, batch note, no Học lại, and double-click calls API once', async () => {
    setFlag(drillOn);
    openStack('auto:due');
    const cards45 = Array.from({ length: 45 }, (_, i) => makeCard(i));
    let releaseReload: ((r: Response) => void) | null = null;
    stackResponder = (n) => {
      if (n === 1) return new Response(JSON.stringify({ stack_id: 'auto:due', cards: cards45 }), { status: 200 });
      return new Promise<Response>((resolve) => { releaseReload = resolve; });
    };

    render(<FlashcardStudyPlayer />);
    if (drillOn) await screen.findByText(/Thẻ 1 trên 20/);
    else await screen.findByText('1 / 20');
    expect(screen.getByText('Mẻ 20 thẻ trong tổng số 45 thẻ đến hạn')).toBeTruthy();

    await rateAll(20, drillOn, 3);
    await screen.findByText('Xong 20 thẻ. Còn 28 thẻ đến hạn hôm nay.');
    expect(screen.queryByRole('button', { name: 'Học lại' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Để mai' }).getAttribute('href')).toBe('/vocabulary/flashcards');

    const nextBtn = screen.getByRole('button', { name: 'Ôn 20 thẻ tiếp' });
    fireEvent.click(nextBtn);
    fireEvent.click(nextBtn);
    await waitFor(() => expect(stackCalls).toBe(2));
    await act(async () => {
      releaseReload?.(new Response(JSON.stringify({ stack_id: 'auto:due', cards: cards45.slice(0, 28) }), { status: 200 }));
    });
    if (drillOn) await screen.findByText(/Thẻ 1 trên 20/);
    else await screen.findByText('1 / 20');
  });

  it('20 cards with 0 Again shows N=0 and only Chọn bộ khác', async () => {
    setFlag(drillOn);
    openStack('auto:due');
    stackResponder = () => new Response(JSON.stringify({
      stack_id: 'auto:due',
      cards: Array.from({ length: 20 }, (_, i) => makeCard(i)),
    }), { status: 200 });

    render(<FlashcardStudyPlayer />);
    if (drillOn) await screen.findByText(/Thẻ 1 trên 20/);
    else await screen.findByText('1 / 20');
    expect(screen.queryByText(/Mẻ 20 thẻ trong tổng số/)).toBeNull();

    await rateAll(20, drillOn, 0);
    await screen.findByText('Xong 20 thẻ. Hôm nay không còn thẻ đến hạn.');
    expect(screen.queryByRole('button', { name: 'Học lại' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Để mai' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Chọn bộ khác' }).getAttribute('href')).toBe('/vocabulary/flashcards');
  });

  it('5 cards with 2 Again shows Ôn 2 thẻ còn lại', async () => {
    setFlag(drillOn);
    openStack('auto:due');
    stackResponder = () => new Response(JSON.stringify({
      stack_id: 'auto:due',
      cards: Array.from({ length: 5 }, (_, i) => makeCard(i)),
    }), { status: 200 });

    render(<FlashcardStudyPlayer />);
    if (drillOn) await screen.findByText(/Thẻ 1 trên 5/);
    else await screen.findByText('1 / 5');

    await rateAll(5, drillOn, 2);
    await screen.findByText('Xong 5 thẻ. Còn 2 thẻ đến hạn hôm nay.');
    expect(screen.queryByRole('button', { name: 'Học lại' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Ôn 2 thẻ còn lại' })).toBeTruthy();
  });

  it('failed reload shows existing error state', async () => {
    setFlag(drillOn);
    openStack('auto:due');
    stackResponder = (n) => {
      if (n === 1) {
        return new Response(JSON.stringify({
          stack_id: 'auto:due',
          cards: Array.from({ length: 2 }, (_, i) => makeCard(i)),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'Máy chủ tạm gián đoạn' }), { status: 500 });
    };

    render(<FlashcardStudyPlayer />);
    if (drillOn) await screen.findByText(/Thẻ 1 trên 2/);
    else await screen.findByText('1 / 2');

    await rateAll(2, drillOn, 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Ôn 1 thẻ còn lại' }));
    // The room answers by status in its own words; the old page repeats the server's.
    await screen.findByText(drillOn ? 'Máy chủ đang gặp sự cố, bạn thử lại sau ít phút.' : 'Máy chủ tạm gián đoạn');
    expect(screen.getByText(drillOn ? 'Chưa mở được bộ thẻ.' : 'Chưa thể mở phiên học')).toBeTruthy();
  });

  it('expired session (401) during reload triggers login redirect (flag off) or sign-in dialog (flag on)', async () => {
    setFlag(drillOn);
    openStack('auto:due');
    stackResponder = (n) => {
      if (n === 1) {
        return new Response(JSON.stringify({
          stack_id: 'auto:due',
          cards: Array.from({ length: 2 }, (_, i) => makeCard(i)),
        }), { status: 200 });
      }
      return new Response('{}', { status: 401 });
    };

    render(<FlashcardStudyPlayer />);
    if (drillOn) await screen.findByText(/Thẻ 1 trên 2/);
    else await screen.findByText('1 / 2');

    await rateAll(2, drillOn, 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Ôn 1 thẻ còn lại' }));
    if (drillOn) {
      await screen.findByText('Phiên đăng nhập đã hết hạn');
      expect(locationMock.replace).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(locationMock.replace).toHaveBeenCalledWith(
        `/login?next=${encodeURIComponent('/vocabulary/flashcards/study?stack=auto%3Adue')}`,
      ));
    }
  });

  if (drillOn) {
    it.each(['focus', 'online'] as const)('401 on batch reload recovers via %s event and loads the next batch', async (eventName) => {
      setFlag(true);
      openStack('auto:due');
      const cards2 = Array.from({ length: 2 }, (_, i) => makeCard(i));
      const nextCard = { ...makeCard(9), headword: 'recovered-word', definition_vi: 'da-tai-lai' };
      stackResponder = (n) => {
        if (n === 1) return new Response(JSON.stringify({ stack_id: 'auto:due', cards: cards2 }), { status: 200 });
        if (n === 2) return new Response('{}', { status: 401 });
        return new Response(JSON.stringify({ stack_id: 'auto:due', cards: [nextCard] }), { status: 200 });
      };

      render(<FlashcardStudyPlayer />);
      await screen.findByText(/Thẻ 1 trên 2/);

      await rateAll(2, true, 1);
      fireEvent.click(await screen.findByRole('button', { name: 'Ôn 1 thẻ còn lại' }));
      await screen.findByText('Phiên đăng nhập đã hết hạn');
      expect(stackCalls).toBe(2);

      // Auth is restored for the same account; focus/online triggers batch reload.
      fireEvent(window, new Event(eventName));
      await screen.findByText(/Thẻ 1 trên 1/);
      expect(screen.getByText('recovered-word')).toBeTruthy();
      expect(screen.queryByText('Phiên đăng nhập đã hết hạn')).toBeNull();
      expect(screen.queryByText('Chưa mở được bộ thẻ.')).toBeNull();
      expect(stackCalls).toBe(3);
    });

    it('repeated 401 on recovered batch reload stays expired without looping', async () => {
      setFlag(true);
      openStack('auto:due');
      const cards2 = Array.from({ length: 2 }, (_, i) => makeCard(i));
      stackResponder = (n) => {
        if (n === 1) return new Response(JSON.stringify({ stack_id: 'auto:due', cards: cards2 }), { status: 200 });
        return new Response('{}', { status: 401 });
      };

      render(<FlashcardStudyPlayer />);
      await screen.findByText(/Thẻ 1 trên 2/);

      await rateAll(2, true, 1);
      fireEvent.click(await screen.findByRole('button', { name: 'Ôn 1 thẻ còn lại' }));
      await screen.findByText('Phiên đăng nhập đã hết hạn');
      expect(stackCalls).toBe(2);

      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(stackCalls).toBe(3));
      await screen.findByText('Phiên đăng nhập đã hết hạn');
      // Give microtasks/effects a chance to settle; must NOT loop automatically.
      await act(async () => { await Promise.resolve(); });
      expect(stackCalls).toBe(3);
    });
  }

  it('non-auto:due stack (auto:all_vocab) keeps existing summary and Học lại', async () => {
    setFlag(drillOn);
    openStack('auto:all_vocab');
    stackResponder = () => new Response(JSON.stringify({
      stack_id: 'auto:all_vocab',
      cards: Array.from({ length: 2 }, (_, i) => makeCard(i)),
    }), { status: 200 });

    render(<FlashcardStudyPlayer />);
    if (drillOn) await screen.findByText(/Thẻ 1 trên 2/);
    else await screen.findByText('1 / 2');

    await rateAll(2, drillOn, 0);
    await screen.findByText(drillOn ? 'Xong bộ thẻ: 2 thẻ' : 'Đã hoàn thành 2 thẻ');
    expect(screen.getByRole('button', { name: 'Học lại' })).toBeTruthy();
  });
});
