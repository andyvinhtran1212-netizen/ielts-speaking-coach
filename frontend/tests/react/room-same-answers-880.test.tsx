// Mục 880 (D-1118) · Đợt 1 (làm lại theo 880-soat.md & thư 2200): Quiz & Thẻ từ.
// Mounts REAL QuizPlayer (flag OFF) vs REAL QuizRoom (flag ON: ['drill']) and
// REAL FlashcardStudyPlayer (flag OFF) vs REAL FlashcardStudyRoom (flag ON).
// - Zero calling the same function twice, zero hand-written room simulation.
// - Compares attempts, finalPerQ, word_stats, writePaths, /end payload, session count,
//   milestone feedback, rendered prompt, options, hint, audio_url, and image_url.
// - Exercises BOTH "Đúng" & "Sai", BOTH "Kiểm tra" button & Enter key, pasted newlines,
//   pagehide keepalive flush, offline->online auto-retry (no extra click), reload/resume,
//   and rapid double-click start.
// - CI runs 8 real-component seeded dual-room episodes (< 20s); CLI sets FUZZ_880_COUNT=200.

import { configure, act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';
import {
  buildSyntheticQuizBank,
  compareFlashcardSnapshots,
  compareQuizSnapshots,
  FLASHCARD_PERSONAL_STACK,
  FLASHCARD_PUBLIC_STACK,
  mulberry32,
  QUIZ_BANK_ID,
  RoomFakeServer,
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
vi.mock('@/components/vocabulary-audio-button', () => ({
  VocabularyAudioButton: ({ url = '', say = '', label, className, children }: {
    url?: string | null; say?: string; label: string; className?: string; children?: React.ReactNode;
  }) => (
    <button
      type="button"
      className={className}
      aria-label={label}
      data-audio-url={url || ''}
      data-audio-say={say || ''}
    >
      {children || label}
    </button>
  ),
}));

let locationMock: { href: string; assign: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn>; pathname: string; search: string };
let fetchCalls: { url: string; method: string; keepalive: boolean; body: unknown }[] = [];

function setDrillFlag(on: boolean) {
  (window as unknown as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: on ? ['drill'] : [],
  };
}

function normalizeHintText(raw: string): string {
  return raw.replace(/^(?:💡\s*|Gợi ý:\s*)/, '').trim();
}

function installQuizRuntime(
  server: RoomFakeServer,
  bankPayload: ReturnType<typeof buildSyntheticQuizBank>,
  { resumeRows = [] as unknown[] } = {},
) {
  scope.params = new URLSearchParams(`bank=${QUIZ_BANK_ID}`);
  scope.user = { id: 'learner-880' };
  scope.status = 'signed-in';
  fetchCalls = [];
  locationMock = {
    href: `https://app.invalid/quiz?bank=${QUIZ_BANK_ID}`,
    assign: vi.fn(),
    replace: vi.fn(),
    pathname: '/quiz',
    search: `?bank=${QUIZ_BANK_ID}`,
  };
  vi.stubGlobal('location', locationMock);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
    fetchCalls.push({
      url: String(url),
      method: String(init?.method || 'GET').toUpperCase(),
      keepalive: Boolean(init?.keepalive),
      body: parsedBody,
    });
    if (String(url).includes('/progress') && String(init?.method).toUpperCase() === 'POST') {
      try {
        const res = await server.postProgress(String(url), parsedBody);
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
      getWith: vi.fn(async (url: string) => (
        url.endsWith('/resume') ? structuredClone(resumeRows) : structuredClone(bankPayload)
      )),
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

type RenderedQuestion = {
  prompt: string;
  options: string[];
  hint: string;
  audioUrl: string;
  imageUrl: string;
};

function explainTexts() {
  const known = new Set(['harbor = bến cảng.', 'Chấp nhận harbor hoặc harbor’s.', 'meadow = đồng cỏ.']);
  return Array.from(document.querySelectorAll('p'))
    .map((p) => (p.textContent || '').trim())
    .filter((text) => known.has(text));
}

/** "Đáp án đúng: …" and "Đáp án chuẩn: …" lines the learner reads after an answer. */
function answerNotes() {
  return Array.from(document.querySelectorAll('p'))
    .map((p) => (p.textContent || '').trim())
    .filter((text) => /^Đáp án (đúng|chuẩn):/.test(text));
}

/** Every text field of a card that the learner studies on its back side. */
function studyTexts(card: Record<string, unknown>) {
  return ['pronunciation', 'definition_vi', 'definition_en', 'example_sentence', 'example', 'collocations',
    'synonyms', 'antonyms', 'memory_hook', 'common_error']
    .flatMap((key) => card[key] ?? [])
    .map(String);
}

/** The percentage printed next to "Độ chính xác" on the result screen. */
function accuracyText() {
  const label = screen.getAllByText('Độ chính xác')[0];
  return (label.parentElement?.textContent || '').match(/\d+(?:[.,]\d+)?%/)?.[0] || '';
}

/**
 * Plays a REAL mounted QuizPlayer (flag OFF) or QuizRoom (flag ON) using deterministic
 * seeded actions: exercises correct & wrong answers, BOTH "Đúng" & "Sai", BOTH "Kiểm tra"
 * button & Enter key, whitespace/curly quotes/pasted newlines, hints & exact audio URLs.
 */
async function playQuizRun(
  drillOn: boolean,
  {
    seed = 880001,
    fault = 'clean',
    forceBoolean = null as ('Đúng' | 'Sai' | null),
    forceTextSubmit = null as ('button' | 'enter' | null),
    resumeRows = [] as unknown[],
    maxSteps = 40,
  }: {
    seed?: number;
    fault?: 'clean' | '503' | 'reorder' | 'offline';
    forceBoolean?: 'Đúng' | 'Sai' | null;
    forceTextSubmit?: 'button' | 'enter' | null;
    resumeRows?: unknown[];
    maxSteps?: number;
  } = {},
) {
  setDrillFlag(drillOn);
  const rng = mulberry32(seed);
  const bank = buildSyntheticQuizBank();
  const server = new RoomFakeServer({
    sessionId: SHARED_QUIZ_SESSION_ID,
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
  });
  installQuizRuntime(server, bank, { resumeRows });
  const { unmount } = render(<QuizPlayer />);

  const rendered: RenderedQuestion[] = [];
  const milestones: { correct: boolean; provisional: boolean; answerNotes: string[]; explainTexts: string[] }[] = [];
  let accuracy = '';
  let sawWordCardExampleAudio = false;
  let usedCheckButton = false;
  let usedSaiButton = false;

  for (let step = 0; step < maxSteps; step += 1) {
    if (screen.queryByRole('heading', { name: /Hoàn tất phiên!|Xong phiên/ })) break;

    const found = await waitFor(() => {
      if (screen.queryByRole('heading', { name: /Hoàn tất phiên!|Xong phiên/ })) return null;
      const el = document.querySelector('article p[tabindex="-1"], .qz-prompt');
      if (!el) throw new Error('waiting for question prompt');
      return el;
    });
    if (!found) break;

    const promptText = found.textContent?.trim() || '';
    const audioBtn = document.querySelector('[data-audio-url]') as HTMLElement | null;
    const imgEl = document.querySelector('article img') as HTMLImageElement | null;
    const hintEl = Array.from(document.querySelectorAll('article p')).find(
      (p) => p.classList.contains('qz-hint') || (p.textContent || '').trim().startsWith('Gợi ý:'),
    );
    const optionButtons = screen.queryAllByRole('button').filter((b) => {
      const t = b.textContent || '';
      return !/Nghe|Thoát|Tiếp|Câu tiếp theo|Kiểm tra|Xem nhanh|Đóng|Lưu/.test(t);
    });
    rendered.push({
      prompt: promptText,
      options: optionButtons.map((b) => (b.textContent || '').replace(/[✓✗]/g, '').trim()),
      hint: hintEl ? normalizeHintText(hintEl.textContent || '') : '',
      audioUrl: audioBtn?.getAttribute('data-audio-url') || '',
      imageUrl: imgEl?.getAttribute('src') || '',
    });

    const textInput = screen.queryByLabelText('Đáp án của bạn') as HTMLInputElement | null;
    const pickWrong = rng() < 0.35;

    if (fault === 'offline' && step === 1) server.offline = true;

    if (textInput) {
      const isVietnamese = promptText.includes('lantern');
      const answer = pickWrong
        ? (isVietnamese ? 'sai' : 'harbr')
        : (isVietnamese ? ' đèn lồng ' : (rng() < 0.5 ? ' harbor’s ' : 'harbor\n'));
      fireEvent.change(textInput, { target: { value: answer } });
      const submitVia = forceTextSubmit ?? (rng() < 0.5 ? 'button' : 'enter');
      if (submitVia === 'button') {
        usedCheckButton = true;
        fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
      } else {
        fireEvent.keyDown(textInput, { key: 'Enter' });
      }
    } else if (screen.queryByRole('button', { name: 'Đúng' })) {
      const chosen: 'Đúng' | 'Sai' = forceBoolean ?? (pickWrong ? 'Sai' : 'Đúng');
      if (chosen === 'Sai') usedSaiButton = true;
      fireEvent.click(screen.getByRole('button', { name: chosen }));
    } else if (screen.queryByRole('button', { name: 'MEA-dow' })) {
      const target = pickWrong ? 'mea-DOW' : 'MEA-dow';
      fireEvent.click(screen.getByRole('button', { name: target }));
    } else if (screen.queryByRole('button', { name: /bến cảng/ })) {
      const target = pickWrong ? /ngọn núi/ : /bến cảng/;
      fireEvent.click(screen.getByRole('button', { name: target }));
    } else if (optionButtons[0]) {
      fireEvent.click(optionButtons[0]);
    }

    const nextBtn = await screen.findByRole('button', { name: /Tiếp →|Câu tiếp theo/ });
    const feedbackCorrect = Boolean(screen.queryByText(/^(✓ Chính xác|Đúng\.)$/));
    const provisional = Boolean(screen.queryByText(/Đã ghi nhận/));
    milestones.push({ correct: feedbackCorrect, provisional, answerNotes: answerNotes(), explainTexts: explainTexts() });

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
      await act(async () => { window.dispatchEvent(new Event('online')); });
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
  await screen.findByRole('heading', { name: /Hoàn tất phiên!|Xong phiên/ });
  const showAllBtn = screen.queryByRole('button', { name: /^Hiện tất cả/ });
  if (showAllBtn) fireEvent.click(showAllBtn);
  const knownExplains = new Set(['harbor = bến cảng.', 'Chấp nhận harbor hoặc harbor’s.', 'meadow = đồng cỏ.']);
  const reviewExplains = Array.from(document.querySelectorAll('.qz-review-item p'))
    .map((p) => (p.textContent || '').trim())
    .filter((text) => knownExplains.has(text));
  accuracy = accuracyText();
  const snap = server.quizSnapshot();
  unmount();
  return { snap, rendered, milestones, reviewExplains, accuracy, sawWordCardExampleAudio, usedCheckButton, usedSaiButton };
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

/**
 * The first card waits for a lazy import, slow on a busy machine. The player
 * starts listening for keys in an effect that runs after the card is on the page.
 */
const cardReady = async (progress: RegExp) => {
  await screen.findByText(progress, undefined, { timeout: 4000 });
  await act(async () => {});
};

// Each case answers a whole quiz or card stack in both rooms, which can pass five seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });
// The first question of a run waits for a lazy import: one second, the default, is too short on a busy machine.
configure({ asyncUtilTimeout: 10_000 });

describe('Mục 880 (D-1118) · Đợt 1 — Quiz & Thẻ từ (real dual-room components)', () => {
  it('comparator catches missing word_stats, wrong write_paths, missing hint, bad audio_url & boolean invert', () => {
    const base = {
      sessionCreates: 1,
      attempts: [{ qid: 'q1', item_key: 'harbor', given: 'Đúng', is_correct: true }],
      wordStatsCount: 1,
      wordStatsByKey: { harbor: { item_key: 'harbor', attempts: 1, correct: 1, mastered: false } },
      writePaths: ['PATCH /api/quiz/sessions/s1', 'POST /api/quiz/sessions/s1/progress'],
      finalPerQ: { 'q1:harbor': { given: 'Đúng', is_correct: true } },
      endBodies: [{ ended_by: 'completed' }],
    };
    const baseUi = [{ prompt: 'P', options: ['A', 'B'], hint: 'Từ 6 chữ cái', audioUrl: 'https://cdn.invalid/a.mp3', imageUrl: '' }];
    expect(compareQuizSnapshots('same', base, base, { oldRendered: baseUi, newRendered: baseUi })).toEqual([]);
    expect(compareQuizSnapshots('no-ws', base, { ...base, wordStatsCount: 0, wordStatsByKey: {} }).some((d) => d.dim === 'word_stats')).toBe(true);
    expect(compareQuizSnapshots('bad-path', base, { ...base, writePaths: ['POST /api/quiz/sessions/s1/wrong'] }).some((d) => d.dim === 'write_paths')).toBe(true);
    expect(compareQuizSnapshots('no-hint', base, base, { oldRendered: baseUi, newRendered: [{ ...baseUi[0], hint: '' }] }).some((d) => d.dim === 'rendered_ui')).toBe(true);
    expect(compareQuizSnapshots('bad-audio', base, base, { oldRendered: baseUi, newRendered: [{ ...baseUi[0], audioUrl: '' }] }).some((d) => d.dim === 'rendered_ui')).toBe(true);
    expect(compareQuizSnapshots('bool-invert', base, { ...base, finalPerQ: { 'q1:harbor': { given: 'Sai', is_correct: false } } }).some((d) => d.dim === 'final_state')).toBe(true);
  });

  it('Quiz: pressing "Sai" sends false/wrong identically in both rooms (catches boolean invert)', async () => {
    const oldRun = await playQuizRun(false, { seed: 880101, forceBoolean: 'Sai' });
    cleanup();
    const newRun = await playQuizRun(true, { seed: 880101, forceBoolean: 'Sai' });
    expect(oldRun.usedSaiButton).toBe(true);
    expect(newRun.usedSaiButton).toBe(true);
    expect(compareQuizSnapshots('quiz-sai', oldRun.snap, newRun.snap, {
      oldRendered: oldRun.rendered,
      newRendered: newRun.rendered,
      oldFeedback: oldRun.milestones,
      newFeedback: newRun.milestones,
    })).toEqual([]);
    const oldBool = oldRun.snap.attempts.find((a) => a.qid === 'q-bool');
    const newBool = newRun.snap.attempts.find((a) => a.qid === 'q-bool');
    expect(oldBool).toMatchObject({ is_correct: false });
    expect(newBool).toMatchObject({ is_correct: false });
  });

  it('Quiz: clicking "Kiểm tra" button submits exact text verbatim in both rooms (never Enter-only)', async () => {
    const oldRun = await playQuizRun(false, { seed: 880102, forceTextSubmit: 'button' });
    cleanup();
    const newRun = await playQuizRun(true, { seed: 880102, forceTextSubmit: 'button' });
    expect(oldRun.usedCheckButton).toBe(true);
    expect(newRun.usedCheckButton).toBe(true);
    expect(compareQuizSnapshots('quiz-check-btn', oldRun.snap, newRun.snap, {
      oldRendered: oldRun.rendered,
      newRendered: newRun.rendered,
      oldFeedback: oldRun.milestones,
      newFeedback: newRun.milestones,
    })).toEqual([]);
    expect(oldRun.rendered.some((r) => r.hint === 'Từ 6 chữ cái')).toBe(true);
    expect(newRun.rendered.some((r) => r.hint === 'Từ 6 chữ cái')).toBe(true);
    expect(oldRun.rendered.some((r) => r.audioUrl === 'https://cdn.invalid/harbor.mp3')).toBe(true);
    expect(newRun.rendered.some((r) => r.audioUrl === 'https://cdn.invalid/harbor.mp3')).toBe(true);
  });

  it.each(['clean', '503', 'reorder', 'offline'] as const)(
    'Quiz real dual-room parity across all 4 input types, word_stats, writePaths, hint, audio_url, fault=%s',
    async (fault) => {
      const oldRun = await playQuizRun(false, { seed: 880010, fault });
      cleanup();
      const newRun = await playQuizRun(true, { seed: 880010, fault });
      const diffs = compareQuizSnapshots(`quiz/${fault}`, oldRun.snap, newRun.snap, {
        oldRendered: oldRun.rendered,
        newRendered: newRun.rendered,
        oldFeedback: oldRun.milestones,
        newFeedback: newRun.milestones,
      });
      expect(diffs).toEqual([]);
      expect(oldRun.snap.writePaths).toEqual([
        `PATCH /api/quiz/sessions/${SHARED_QUIZ_SESSION_ID}`,
        `POST /api/quiz/sessions/${SHARED_QUIZ_SESSION_ID}/progress`,
      ]);
      expect(newRun.snap.writePaths).toEqual(oldRun.snap.writePaths);
      expect(oldRun.snap.wordStatsCount).toBeGreaterThan(0);
      expect(newRun.snap.wordStatsCount).toBeGreaterThan(0);
      expect(oldRun.snap.sessionCreates).toBe(1);
      expect(newRun.snap.sessionCreates).toBe(1);
    },
  );

  it('Milestone pagehide: fires keepalive POST /progress immediately after answer in both rooms', async () => {
    for (const drillOn of [false, true]) {
      setDrillFlag(drillOn);
      const server = new RoomFakeServer({ sessionId: SHARED_QUIZ_SESSION_ID });
      installQuizRuntime(server, buildSyntheticQuizBank());
      const { unmount } = render(<QuizPlayer />);
      await waitFor(() => expect(document.querySelector('article p[tabindex="-1"], .qz-prompt')).not.toBeNull());
      fireEvent.click(screen.getByRole('button', { name: /bến cảng/ }));
      await screen.findByRole('button', { name: /Tiếp →|Câu tiếp theo/ });
      fetchCalls = [];
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      const keepalives = fetchCalls.filter((c) => c.keepalive && c.method === 'POST' && c.url.includes('/progress'));
      expect(keepalives.length).toBeGreaterThanOrEqual(1);
      unmount();
      cleanup();
    }
  });

  it('Milestone offline->online (NO extra click): QuizRoom auto-flushes outbox on online event', async () => {
    setDrillFlag(true);
    const server = new RoomFakeServer({ sessionId: SHARED_QUIZ_SESSION_ID, offline: true });
    installQuizRuntime(server, buildSyntheticQuizBank());
    render(<QuizPlayer />);
    await waitFor(() => expect(document.querySelector('article p[tabindex="-1"], .qz-prompt')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /bến cảng/ }));
    await screen.findByRole('button', { name: 'Câu tiếp theo' });
    // First attempt failed offline -> canonicalAnswers still empty
    const writesBefore = server.progressBodies.length;
    server.offline = false;
    // Dispatch online WITHOUT clicking any button!
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(server.progressBodies.length).toBeGreaterThan(writesBefore));
    expect(server.canonicalAnswers.size).toBeGreaterThanOrEqual(1);
  });

  it('Milestone reload/resume: both rooms restore saved word_stats and finish identically', async () => {
    const resumeRows = [
      { item_key: 'harbor', skills_passed: ['meaning'], credit_count: 1, production_done: false, correct_count: 1, wrong_count: 0 },
    ];
    const oldRun = await playQuizRun(false, { seed: 880055, resumeRows });
    cleanup();
    const newRun = await playQuizRun(true, { seed: 880055, resumeRows });
    expect(compareQuizSnapshots('quiz-resume', oldRun.snap, newRun.snap, {
      oldRendered: oldRun.rendered,
      newRendered: newRun.rendered,
      oldFeedback: oldRun.milestones,
      newFeedback: newRun.milestones,
    })).toEqual([]);
  });

  it('Milestone double-click start: rapid double-click on "Ôn tập lại" creates exactly 1 session', async () => {
    for (const drillOn of [false, true]) {
      setDrillFlag(drillOn);
      const server = new RoomFakeServer({ sessionId: SHARED_QUIZ_SESSION_ID });
      const allMastered = [
        { item_key: 'harbor', skills_passed: ['meaning', 'spelling'], credit_count: 2, production_done: true, correct_count: 2, wrong_count: 0 },
        { item_key: 'meadow', skills_passed: ['meaning', 'form'], credit_count: 2, production_done: true, correct_count: 2, wrong_count: 0 },
        { item_key: 'lantern', skills_passed: ['production', 'meaning'], credit_count: 2, production_done: true, correct_count: 2, wrong_count: 0 },
      ];
      installQuizRuntime(server, buildSyntheticQuizBank(), { resumeRows: allMastered });
      const { unmount } = render(<QuizPlayer />);
      const reviewBtn = await screen.findByRole('button', { name: /Ôn tập lại/ });
      fireEvent.click(reviewBtn);
      fireEvent.click(reviewBtn);
      await waitFor(() => expect(server.sessionCreates.length).toBeGreaterThanOrEqual(1));
      expect(server.sessionCreates).toHaveLength(1);
      unmount();
      cleanup();
    }
  });

  it('Quiz: quick-view word card example audio button differs (old=true, new=false)', async () => {
    const oldRun = await playQuizRun(false, { seed: 880001, fault: 'clean' });
    cleanup();
    const newRun = await playQuizRun(true, { seed: 880001, fault: 'clean' });
    expect(oldRun.sawWordCardExampleAudio).toBe(true);
    expect(newRun.sawWordCardExampleAudio).toBe(false);
  });

  it('Flashcards personal: rapid double-click + 503 retry reuse identical client_review_id and writePaths', async () => {
    const runFlashcard = async (drillOn: boolean) => {
      setDrillFlag(drillOn);
      const server = new RoomFakeServer({ fail503Times: 1 });
      installFlashcardRuntime(server, 'auto:due');
      const { unmount } = render(<FlashcardStudyPlayer />);
      await cardReady(/1 \/ 2|Thẻ 1 trên 2/);

      fireEvent.keyDown(document.body, { key: ' ' });
      const goodBtn = screen.getByRole('button', { name: /^(Tốt|Nhớ)/ });
      fireEvent.click(goodBtn);
      fireEvent.click(goodBtn);
      const retryBtn = await screen.findByRole('button', { name: 'Thử lưu lại' });
      expect(server.reviewRequests).toHaveLength(1);
      const firstId = server.reviewRequests[0].body.client_review_id;

      fireEvent.click(retryBtn);
      await cardReady(/2 \/ 2|Thẻ 2 trên 2/);
      expect(server.reviewRequests).toHaveLength(2);
      expect(server.reviewRequests[1].body.client_review_id).toBe(firstId);
      expect(server.reviewRequests[1].requestId).toBe(firstId);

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

  it('Quiz: the answer key shown after each answer and the final accuracy match in both rooms', async () => {
    const seen: string[] = [];
    for (const seed of [880001, 880002]) {
      const oldRun = await playQuizRun(false, { seed });
      cleanup();
      const newRun = await playQuizRun(true, { seed });
      cleanup();
      expect(newRun.milestones).toEqual(oldRun.milestones);
      expect(newRun.reviewExplains).toEqual(oldRun.reviewExplains);
      expect(newRun.reviewExplains.length).toBeGreaterThanOrEqual(1);
      expect(oldRun.accuracy).toMatch(/%$/);
      expect(newRun.accuracy).toBe(oldRun.accuracy);
      seen.push(...oldRun.milestones.flatMap((m) => m.answerNotes));
      const explains = oldRun.milestones.flatMap((m) => m.explainTexts);
      expect(explains.length).toBeGreaterThanOrEqual(1);
    }
    expect(seen.some((text) => text.startsWith('Đáp án đúng:'))).toBe(true);
    expect(seen.some((text) => text.startsWith('Đáp án chuẩn:'))).toBe(true);
  });

  it('Flashcards: the back of every card shows the same study text in both rooms', async () => {
    const readBacks = async (drillOn: boolean, stackId: string, cards: Record<string, unknown>[]) => {
      localStorage.clear();
      setDrillFlag(drillOn);
      installFlashcardRuntime(new RoomFakeServer(), stackId);
      const { unmount } = render(<FlashcardStudyPlayer />);
      const backs: string[][] = [];
      for (let i = 1; i <= cards.length; i += 1) {
        await cardReady(new RegExp(`${i} / 2|Thẻ ${i} trên 2`));
        fireEvent.keyDown(document.body, { key: ' ' });
        const shown = document.body.textContent || '';
        backs.push(studyTexts(cards[i - 1]).filter((text) => shown.includes(text)));
        fireEvent.keyDown(document.body, { key: stackId.startsWith('wiki:') ? '2' : '4' });
      }
      unmount();
      cleanup();
      return backs;
    };
    for (const [stackId, cards] of [
      ['auto:due', FLASHCARD_PERSONAL_STACK.cards],
      ['wiki:sample-880', FLASHCARD_PUBLIC_STACK.cards],
    ] as [string, Record<string, unknown>[]][]) {
      const oldBacks = await readBacks(false, stackId, cards);
      const newBacks = await readBacks(true, stackId, cards);
      expect(oldBacks.every((texts) => texts.length > 0)).toBe(true);
      expect(newBacks).toEqual(oldBacks);
    }
  });

  it.each(['phím', 'nút'])('Flashcards public wiki: marks by %s match across both rooms', async (via) => {
    const mark = (key: '1' | '2') => {
      if (via === 'phím') fireEvent.keyDown(document.body, { key });
      else fireEvent.click(screen.getByRole('button', { name: key === '1' ? /Cần ôn/ : /nhớ/i }));
    };
    const runPublic = async (drillOn: boolean) => {
      localStorage.clear();
      setDrillFlag(drillOn);
      const server = new RoomFakeServer();
      installFlashcardRuntime(server, 'wiki:sample-880');
      const { unmount } = render(<FlashcardStudyPlayer />);
      await cardReady(/1 \/ 2|Thẻ 1 trên 2/);
      fireEvent.keyDown(document.body, { key: ' ' });
      mark('1');
      await cardReady(/2 \/ 2|Thẻ 2 trên 2/);
      fireEvent.keyDown(document.body, { key: ' ' });
      mark('2');
      await screen.findByText(/Đã hoàn thành 2 thẻ|Xong bộ thẻ: 2 thẻ/);
      const marks = Object.entries(localStorage)
        .filter(([k]) => k.includes('sample-880'))
        .map(([, v]) => v);
      unmount();
      return marks;
    };

    const oldMarks = await runPublic(false);
    const newMarks = await runPublic(true);
    expect(oldMarks.length).toBeGreaterThan(0);
    expect(newMarks).toEqual(oldMarks);
  });

  it('Flashcards intentional FR-003 diff: pre-flip rating blocked only in new room', async () => {
    setDrillFlag(true);
    const server = new RoomFakeServer();
    installFlashcardRuntime(server, 'auto:due');
    render(<FlashcardStudyPlayer />);
    await cardReady(/Thẻ 1 trên 2/);
    fireEvent.keyDown(document.body, { key: '3' });
    await act(async () => {});
    expect(server.reviewRequests).toHaveLength(0);
    expect(screen.getByText('Lật thẻ để chấm mức nhớ.')).toBeTruthy();
  });

  it('Quiz real-component seeded dual-room fuzz (CI: 2 seeds; CLI FUZZ_880_COUNT=200)', async () => {
    const custom = process.env.FUZZ_880_SEEDS
      ? process.env.FUZZ_880_SEEDS.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
      : null;
    const count = Number(process.env.FUZZ_880_COUNT || '2');
    const seeds = custom && custom.length > 0 ? custom : Array.from({ length: count }, (_, i) => 880000 + i);
    const faults: Array<'clean' | '503' | 'reorder' | 'offline'> = ['clean', '503', 'reorder', 'offline'];

    let mismatches = 0;
    const firstDiffs: unknown[] = [];
    for (let i = 0; i < seeds.length; i += 1) {
      const seed = seeds[i];
      const fault = faults[i % faults.length];
      const oldRun = await playQuizRun(false, { seed, fault });
      cleanup();
      const newRun = await playQuizRun(true, { seed, fault });
      cleanup();
      const diffs = compareQuizSnapshots(`seed=${seed}/${fault}`, oldRun.snap, newRun.snap, {
        oldRendered: oldRun.rendered,
        newRendered: newRun.rendered,
        oldFeedback: oldRun.milestones,
        newFeedback: newRun.milestones,
      });
      if (diffs.length > 0) {
        mismatches += 1;
        if (firstDiffs.length < 3) firstDiffs.push({ seed, fault, diffs });
      }
    }
    if (process.env.FUZZ_880_REPORT) {
      const fs = await import('node:fs');
      fs.writeFileSync(
        process.env.FUZZ_880_REPORT,
        JSON.stringify({ total: seeds.length, mismatches, firstDiffs, seeds }, null, 2),
      );
    }
    expect(mismatches).toBe(0);
  }, 300_000);
});
