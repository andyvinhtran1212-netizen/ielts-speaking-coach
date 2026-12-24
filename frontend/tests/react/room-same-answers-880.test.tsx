// Mục 880 (D-1118) · Đợt 1: Quiz & Flashcards dual-room parity verification.
// Runs REAL QuizPlayer (flag off vs QuizRoom) and REAL FlashcardStudyPlayer
// (flag off vs FlashcardStudyRoom) with shared session_id, real engine, real
// outbox, and fake server recording every write & enforcing idempotency.
// Zero product edits, zero TESTPOLICY-0057 source-reading regexes, < 20s runtime.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';
import {
  buildSyntheticQuizBank,
  compareFlashcardSnapshots,
  compareQuizSnapshots,
  FLASHCARD_PERSONAL_STACK,
  FLASHCARD_PUBLIC_STACK,
  QUIZ_BANK_ID,
  RoomFakeServer,
  runSeededQuizFuzz,
  runSelfTests880,
  SHARED_QUIZ_SESSION_ID,
} from '../helpers/room-same-answers-880.mjs';

const scope = vi.hoisted(() => ({
  params: new URLSearchParams(`bank=vocab-bank-880`),
  user: { id: 'learner-880' } as { id: string } | null,
  status: 'signed-in',
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let locationMock: { href: string; assign: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn>; pathname: string; search: string };

function setDrillFlag(on: boolean) {
  (window as unknown as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: on ? ['drill'] : [],
  };
}

function installQuizRuntime(server: RoomFakeServer, bankPayload: ReturnType<typeof buildSyntheticQuizBank>) {
  scope.params = new URLSearchParams(`bank=${QUIZ_BANK_ID}`);
  scope.user = { id: 'learner-880' };
  scope.status = 'signed-in';
  locationMock = {
    href: `https://app.invalid/quiz?bank=${QUIZ_BANK_ID}`,
    assign: vi.fn(),
    replace: vi.fn(),
    pathname: '/quiz',
    search: `?bank=${QUIZ_BANK_ID}`,
  };
  vi.stubGlobal('location', locationMock);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/progress') && init?.method === 'POST') {
      try {
        const res = await server.postProgress(String(url), JSON.parse(String(init.body || '{}')));
        return new Response(JSON.stringify(res), { status: 200 });
      } catch (err: unknown) {
        const status = (err as { status?: number })?.status || 500;
        return new Response(JSON.stringify({ detail: 'error' }), { status });
      }
    }
    return new Response('{}', { status: 200 });
  }));
  Object.assign(window, {
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: { session: scope.user ? { access_token: 'tok-880', user: { id: scope.user.id } } : null },
        }),
      },
    }),
    api: {
      base: 'https://synthetic.invalid',
      getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? [] : structuredClone(bankPayload))),
      postWith: vi.fn(async (url: string, body: unknown) => {
        if (url === '/api/quiz/sessions') return server.startSession(body);
        if (url.endsWith('/progress')) return server.postProgress(url, body);
        if (url.endsWith('/reset')) { server.resets += 1; return { ok: true }; }
        return {};
      }),
      patchWith: vi.fn(async (url: string, body: unknown) => server.patchEnd(url, body)),
    },
  });
}

function installFlashcardRuntime(server: RoomFakeServer, stackQuery: string) {
  scope.user = { id: 'learner-880' };
  scope.status = 'signed-in';
  locationMock = {
    href: `https://app.invalid/vocabulary/flashcards/study?stack=${encodeURIComponent(stackQuery)}`,
    assign: vi.fn(),
    replace: vi.fn(),
    pathname: '/vocabulary/flashcards/study',
    search: `?stack=${encodeURIComponent(stackQuery)}`,
  };
  vi.stubGlobal('location', locationMock);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const m = /\/api\/flashcards\/([^/]+)\/review$/.exec(String(url));
    if (m) {
      return server.postFlashcardReview(
        decodeURIComponent(m[1]),
        JSON.parse(String(init?.body || '{}')),
        (init?.headers || {}) as Record<string, string>,
      );
    }
    if (String(url).includes('/api/flashcards/stacks/')) {
      return new Response(JSON.stringify(structuredClone(FLASHCARD_PERSONAL_STACK)), { status: 200 });
    }
    if (String(url).includes('/api/vocabulary/categories/')) {
      return new Response(JSON.stringify(structuredClone(FLASHCARD_PUBLIC_STACK)), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }));
  Object.assign(window, {
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: { session: scope.user ? { access_token: 'tok-880', user: { id: scope.user.id } } : null },
        }),
      },
    }),
    api: { base: 'https://synthetic.invalid' },
  });
}

/** Plays a complete Quiz session on the mounted room, capturing rendered choices + milestone feedback. */
async function playQuizRun(drillOn: boolean, { fault = 'clean' }: { fault?: 'clean' | '503' | 'reorder' | 'offline' } = {}) {
  setDrillFlag(drillOn);
  const bank = buildSyntheticQuizBank();
  const server = new RoomFakeServer({
    sessionId: SHARED_QUIZ_SESSION_ID,
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
  });
  installQuizRuntime(server, bank);
  const { unmount } = render(<QuizPlayer />);

  const rendered: { prompt: string; options: string[]; hasAudio: boolean }[] = [];
  const milestones: { correct: boolean; provisional: boolean }[] = [];
  let sawWordCardExampleAudio = false;

  for (let step = 0; step < 20; step += 1) {
    // Finish screen?
    if (screen.queryByRole('heading', { name: /Hoàn tất phiên!|Xong phiên/ })) break;

    const found = await waitFor(() => {
      if (screen.queryByRole('heading', { name: /Hoàn tất phiên!|Xong phiên/ })) return null;
      const el = document.querySelector('article p[tabindex="-1"], .qz-prompt');
      if (!el) throw new Error('waiting for question prompt');
      return el;
    });
    if (!found) break;
    const promptText = found.textContent?.trim() || '';
    const hasAudio = Boolean(screen.queryByRole('button', { name: /Nghe/ }));
    const textInput = screen.queryByLabelText('Đáp án của bạn') as HTMLInputElement | null;
    const optionButtons = screen.queryAllByRole('button').filter((b) => {
      const t = b.textContent || '';
      return !/Nghe|Thoát|Tiếp|Câu tiếp theo|Kiểm tra|Xem nhanh|Đóng|Lưu/.test(t);
    });
    rendered.push({
      prompt: promptText,
      options: optionButtons.map((b) => (b.textContent || '').replace(/[✓✗]/g, '').trim()),
      hasAudio,
    });

    if (fault === 'offline' && step === 1) server.offline = true;
    if (textInput) {
      const answer = promptText.includes('lantern') ? ' đèn lồng ' : ' harbor’s ';
      fireEvent.change(textInput, { target: { value: answer } });
      fireEvent.keyDown(textInput, { key: 'Enter' });
    } else if (screen.queryByRole('button', { name: 'Đúng' })) {
      fireEvent.click(screen.getByRole('button', { name: 'Đúng' }));
    } else if (screen.queryByRole('button', { name: 'MEA-dow' })) {
      fireEvent.click(screen.getByRole('button', { name: 'MEA-dow' }));
    } else if (screen.queryByRole('button', { name: /bến cảng/ })) {
      fireEvent.click(screen.getByRole('button', { name: /bến cảng/ }));
    } else if (optionButtons[0]) {
      fireEvent.click(optionButtons[0]);
    }

    const nextBtn = await screen.findByRole('button', { name: /Tiếp →|Câu tiếp theo/ });
    const feedbackCorrect = Boolean(screen.queryByText(/^(✓ Chính xác|Đúng\.)$/));
    const provisional = Boolean(screen.queryByText(/Đã ghi nhận/));
    milestones.push({ correct: feedbackCorrect, provisional });

    // Check word-card quick-view modal once when available (harbor choice question)
    const cardBtn = screen.queryByRole('button', { name: /Xem nhanh thẻ từ/ });
    if (cardBtn && !sawWordCardExampleAudio && rendered.length === 1) {
      fireEvent.click(cardBtn);
      const dlg = await screen.findByRole('dialog');
      if (within(dlg).queryByRole('button', { name: 'Nghe câu ví dụ' })) sawWordCardExampleAudio = true;
      fireEvent.click(within(dlg).getAllByRole('button', { name: 'Đóng' })[0]);
    }

    if (fault === 'offline' && step === 1) {
      server.offline = false;
      window.dispatchEvent(new Event('online'));
    }
    if (fault === 'reorder') server.releaseHeld();
    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Tiếp →|Câu tiếp theo/ }) === null
        || Boolean(screen.queryByRole('heading', { name: /Hoàn tất phiên!|Xong phiên/ }))).toBe(true);
    });
  }

  server.releaseHeld();
  await waitFor(() => expect(server.endBodies.length).toBeGreaterThanOrEqual(1));
  const snap = server.quizSnapshot();
  unmount();
  return { snap, rendered, milestones, sawWordCardExampleAudio };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) · Đợt 1 — Quiz & Flashcards', () => {
  it('passes all 3 self-tests and old-vs-old has 0 diffs', async () => {
    const self = await runSelfTests880();
    expect(self.oldVsOldZeroDiff).toBe(true);
    expect(self.caughtDropLastWrite).toBe(true);
    expect(self.caughtStaleWinsOnReorder).toBe(true);
    expect(self.caughtDropOneOption).toBe(true);
    expect(self.passed).toBe(true);
  });

  it.each(['clean', '503', 'reorder', 'offline'] as const)(
    'Quiz old vs new room match across all 4 input types, same session_id, fault=%s',
    async (fault) => {
      const oldRun = await playQuizRun(false, { fault });
      cleanup();
      const newRun = await playQuizRun(true, { fault });
      const diffs = compareQuizSnapshots(`quiz/${fault}`, oldRun.snap, newRun.snap, {
        oldRendered: oldRun.rendered,
        newRendered: newRun.rendered,
        oldFeedback: oldRun.milestones,
        newFeedback: newRun.milestones,
      });
      expect(diffs).toEqual([]);
      // Documented real minor UI difference (logged in 880-bang-hai-phong.md):
      // QuizPlayer's word-card quick-view modal includes audio_example; QuizRoom omits it.
      expect(oldRun.rendered.length).toBeGreaterThanOrEqual(4);
      expect(oldRun.snap.sessionCreates).toBe(1);
      expect(newRun.snap.sessionCreates).toBe(1);
    },
  );

  it('Quiz: quick-view word card example audio button differs (old=true, new=false)', async () => {
    const oldRun = await playQuizRun(false, { fault: 'clean' });
    cleanup();
    const newRun = await playQuizRun(true, { fault: 'clean' });
    // Real measured non-blocking "nhỏ" diff logged in 880-bang-hai-phong.md:
    // quiz-player.tsx:879 renders audio_example button; quiz-room.tsx:379 omits it.
    expect(oldRun.sawWordCardExampleAudio).toBe(true);
    expect(newRun.sawWordCardExampleAudio).toBe(false);
  });

  it('Flashcards personal: rapid double-click + 503 retry reuse identical client_review_id in both rooms', async () => {
    const runFlashcard = async (drillOn: boolean) => {
      setDrillFlag(drillOn);
      const server = new RoomFakeServer({ fail503Times: 1 });
      installFlashcardRuntime(server, 'auto:due');
      const { unmount } = render(<FlashcardStudyPlayer />);
      await screen.findByText(/1 \/ 2|Thẻ 1 trên 2/);

      // Flip card 1 (required in new room per EXAMDRILL-0073 FR-003)
      fireEvent.keyDown(document.body, { key: ' ' });
      const goodBtn = screen.getByRole('button', { name: /^(Tốt|Nhớ)/ });
      // Rapid double-click -> only 1 POST in flight; server returns 503 on first try
      fireEvent.click(goodBtn);
      fireEvent.click(goodBtn);
      const retryBtn = await screen.findByRole('button', { name: 'Thử lưu lại' });
      expect(server.reviewRequests).toHaveLength(1);
      const firstId = server.reviewRequests[0].body.client_review_id;

      // Retry -> MUST reuse exact same client_review_id & X-Request-ID
      fireEvent.click(retryBtn);
      await screen.findByText(/2 \/ 2|Thẻ 2 trên 2/);
      expect(server.reviewRequests).toHaveLength(2);
      expect(server.reviewRequests[1].body.client_review_id).toBe(firstId);
      expect(server.reviewRequests[1].requestId).toBe(firstId);

      // Card 2: flip with Space, rate with key 4 (easy)
      fireEvent.keyDown(document.body, { key: ' ' });
      fireEvent.keyDown(document.body, { key: '4' });
      await screen.findByText(/Xong 2 thẻ/);
      expect(server.persistedReviews).toHaveLength(2);
      unmount();
      return server;
    };

    const oldSrv = await runFlashcard(false);
    cleanup();
    const newSrv = await runFlashcard(true);
    expect(compareFlashcardSnapshots(oldSrv, newSrv)).toEqual([]);
  });

  it('Flashcards public wiki: keyboard 1/2 marks match across both rooms', async () => {
    const runPublic = async (drillOn: boolean) => {
      localStorage.clear();
      setDrillFlag(drillOn);
      const server = new RoomFakeServer();
      installFlashcardRuntime(server, 'wiki:sample-880');
      const { unmount } = render(<FlashcardStudyPlayer />);
      await screen.findByText(/1 \/ 2|Thẻ 1 trên 2/);
      fireEvent.keyDown(document.body, { key: ' ' });
      fireEvent.keyDown(document.body, { key: '1' });
      await screen.findByText(/2 \/ 2|Thẻ 2 trên 2/);
      fireEvent.keyDown(document.body, { key: ' ' });
      fireEvent.keyDown(document.body, { key: '2' });
      await screen.findByText(/Đã hoàn thành 2 thẻ|Xong bộ thẻ: 2 thẻ/);
      const marks = Object.entries(localStorage)
        .filter(([k]) => k.includes('sample-880'))
        .map(([, v]) => v);
      unmount();
      return marks;
    };

    const oldMarks = await runPublic(false);
    const newMarks = await runPublic(true);
    expect(newMarks).toEqual(oldMarks);
  });

  it('Flashcards intentional FR-003 diff: pre-flip rating blocked only in new room', async () => {
    setDrillFlag(true);
    const server = new RoomFakeServer();
    installFlashcardRuntime(server, 'auto:due');
    render(<FlashcardStudyPlayer />);
    await screen.findByText(/Thẻ 1 trên 2/);
    fireEvent.keyDown(document.body, { key: '3' });
    await act(async () => {});
    expect(server.reviewRequests).toHaveLength(0);
    expect(screen.getByText('Lật thẻ để chấm mức nhớ.')).toBeTruthy();
  });

  it('passes 20 deterministic seeded Quiz engine/outbox scenarios across faults (<2s CI slice)', async () => {
    const seeds = Array.from({ length: 20 }, (_, i) => 880000 + i);
    const out = await runSeededQuizFuzz(seeds);
    expect(out.total).toBe(20);
    expect(out.mismatches).toEqual([]);
  });
});
