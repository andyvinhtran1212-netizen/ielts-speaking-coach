// Mục 880 (D-1118) · Bước 2 — Luyện nghe (`ProgrammeFormRunner` flag OFF vs flag ON 'listening-practice').
// Strictly REAL dual-room comparison (per thư 2255 §2):
//   - mounts <ProgrammeFormRunner /> twice per case with a stateful fake server
//   - verifies exact submit path, submit body, flush-before-submit order, final server answers
//   - verifies reload with unsaved local copy in BOTH rooms
//   - verifies leading/trailing spaces, curly quotes, Vietnamese diacritics, and newlines verbatim
//   - verifies pagehide + offline->online in BOTH old and new rooms
//   - verifies 503 recovery and out-of-order PATCH replies
//   - supports LP_880_SEEDS=200 for manual runs (CI default 4, < 20s)
// Zero product edits, zero hand-simulated rooms.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-lp' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

const TEST_ID = 'lp-test-880';
const ATTEMPT_ID = 'lp-attempt-880';
const SUBMIT_PATH = `/api/listening/tests/attempts/${ATTEMPT_ID}/submit`;
const ANSWERS_PATH = `/api/listening/tests/attempts/${ATTEMPT_ID}/answers`;
const TRICKY_TEXT = '  “Hà Nội” — café\nline 2  ';
const LP_SEED_COUNT = Math.max(1, Number(process.env.LP_880_SEEDS || 4));

const QUESTIONS = [
  {
    q_num: 1,
    source_item_id: 'item-1',
    prompt: 'Mai rủ ai cùng luyện nghe?',
    response_type: 'single_choice',
    options: { A: 'Cả hai bạn', B: 'Chỉ mình Ben' },
  },
  {
    q_num: 2,
    source_item_id: 'item-2',
    prompt: 'Chọn hai kỹ năng được nhắc tới',
    response_type: 'multiple_choice',
    options: { A: 'Viết tên riêng', B: 'Đọc bảng giá', C: 'Nghe số điện thoại' },
  },
  {
    q_num: 3,
    source_item_id: 'item-3',
    prompt: 'Ghi lại địa điểm gặp mặt',
    response_type: 'short_answer',
    options: {},
  },
];

const GUIDED_Q1 = {
  q_num: 1,
  first_answer: 'A',
  state: 'checked',
  correct: true,
  expected: ['A'],
  rationale: 'Người nói rủ cả hai bạn.',
  reference_answers: [],
  required_facts: [],
  optional_facts: [],
  self_review_rationale: '',
  core_info: '',
  answer_sentence: '',
};

const PROGRAMME_TEST = {
  scoring_policy: 'report_only',
  title: 'Bài luyện nghe 880',
  programme_id: 'general-listening-practice',
  listening_lesson_id: 'lesson-880',
  replay_policy: 'allowed',
  audio_url: 'https://audio.test/lp-880.wav',
  sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: QUESTIONS } }] }],
};

function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class LpFakeServer {
  answers = new Map<number, string>();
  patchHistory: Array<{ q_num: number; user_answer: string }> = [];
  requestLog: Array<{ method: string; url: string; body?: unknown }> = [];
  revealCalls: number[] = [];
  submitBodies: unknown[] = [];
  submitPaths: string[] = [];
  submitCalls = 0;
  writePaths: string[] = [];
  analyticsPaths: string[] = [];
  private failNextPatch = false;
  private patchHook: ((body: { q_num: number; user_answer: string }, apply: () => void) => Promise<void>) | null = null;
  offline = false;

  failOnce() { this.failNextPatch = true; }
  setPatchHook(hook: ((body: { q_num: number; user_answer: string }, apply: () => void) => Promise<void>) | null) {
    this.patchHook = hook;
  }

  snapshot() {
    const finalAnswers = Object.fromEntries(
      [...this.answers.entries()].sort(([a], [b]) => a - b),
    );
    return {
      finalAnswers,
      uniqueWritePaths: [...new Set(this.writePaths)].sort(),
      revealCalls: [...this.revealCalls].sort((a, b) => a - b),
      submitCalls: this.submitCalls,
      submitPaths: [...this.submitPaths],
      submitBodies: [...this.submitBodies],
    };
  }

  installApi() {
    const server = this;
    const api = {
      getWith: vi.fn(async (url: string) => {
        if (url.endsWith('/guided-state')) return { attempt_id: ATTEMPT_ID, items: [] };
        if (url === `/api/listening/tests/attempts/${ATTEMPT_ID}`) {
          return {
            attempt_id: ATTEMPT_ID,
            status: 'in_progress',
            answers: [...server.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
          };
        }
        return PROGRAMME_TEST;
      }),
      postWith: vi.fn(async (url: string, body?: Record<string, unknown>) => {
        if (url.startsWith('/api/analytics/')) {
          server.analyticsPaths.push(`POST ${url}`);
          return { ok: true };
        }
        server.writePaths.push(`POST ${url}`);
        server.requestLog.push({ method: 'POST', url, body });
        if (url.endsWith('/reveal')) {
          const qn = Number(body?.q_num ?? 1);
          server.revealCalls.push(qn);
          return {
            attempt_id: ATTEMPT_ID,
            items: [{ ...GUIDED_Q1, q_num: qn, first_answer: server.answers.get(qn) || '' }],
          };
        }
        if (url.includes('/submit')) {
          server.submitCalls += 1;
          server.submitPaths.push(url);
          server.submitBodies.push(body ?? {});
          return { attempt_id: ATTEMPT_ID, status: 'submitted' };
        }
        if (url.endsWith('/playback-started')) return { accepted: true };
        return {
          attempt_id: ATTEMPT_ID,
          answers: [...server.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
        };
      }),
      patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer: string }) => {
        server.writePaths.push(`PATCH ${url}`);
        server.requestLog.push({ method: 'PATCH', url, body });
        if (server.offline) throw new TypeError('Failed to fetch');
        if (server.failNextPatch) {
          server.failNextPatch = false;
          const err = new Error('Service Unavailable') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        const apply = () => {
          server.patchHistory.push({ q_num: Number(body.q_num), user_answer: String(body.user_answer ?? '') });
          server.answers.set(Number(body.q_num), String(body.user_answer ?? ''));
        };
        if (server.patchHook) {
          await server.patchHook(body, apply);
        } else {
          apply();
        }
        return {};
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });
    return api;
  }
}

function setLpFlag(on: boolean) {
  Object.assign(window, {
    __AVER_RUNTIME_CONFIG__: {
      environment: 'production',
      examRoomSurfaces: on ? ['listening-practice'] : [],
    },
  });
}

async function mountLp(roomOn: boolean, server: LpFakeServer, clearStorage = true) {
  if (clearStorage) window.localStorage.clear();
  setLpFlag(roomOn);
  server.installApi();
  const view = render(<ProgrammeFormRunner testId={TEST_ID} />);
  await screen.findByText(QUESTIONS[0].prompt);
  if (roomOn) {
    await waitFor(
      () => expect(screen.getByRole('radio', { name: /Cả hai bạn/ }).matches(':disabled')).toBe(false),
      { timeout: 5000 },
    );
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  return view;
}

async function clickSubmit(roomOn: boolean) {
  const trigger = await waitFor(() => {
    const btn = screen.getByRole('button', { name: 'Hoàn thành và xem lại' });
    if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') {
      throw new Error('submit trigger still disabled');
    }
    return btn;
  });
  fireEvent.click(trigger);
  if (roomOn) {
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' }));
  }
}

function readAudioSrc() {
  const el = document.querySelector('audio');
  return el?.getAttribute('src') || '';
}

function readDisplayedOptions() {
  return Array.from(document.querySelectorAll('.programme-options label'))
    .map((el) => (el.textContent || '').trim());
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  window.localStorage.clear();
  vi.stubGlobal('crypto', { randomUUID: () => 'lp-claim-880' });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal('location', { ...window.location, assign: vi.fn(), replace: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) · Bước 2 — Luyện nghe (ProgrammeFormRunner real dual-room)', () => {
  it('Parity across single_choice switch, multiple_choice deselect, short_answer autosave + clear, audio src, options, and guided feedback', async () => {
    const runOne = async (roomOn: boolean) => {
      const srv = new LpFakeServer();
      const { unmount } = await mountLp(roomOn, srv);
      const audioSrc = readAudioSrc();
      const options = readDisplayedOptions();

      fireEvent.click(screen.getByRole('radio', { name: /Cả hai bạn/ }));
      fireEvent.click(screen.getByRole('radio', { name: /Chỉ mình Ben/ }));

      const cbA = screen.getByRole('checkbox', { name: /Viết tên riêng/ });
      const cbB = screen.getByRole('checkbox', { name: /Đọc bảng giá/ });
      fireEvent.click(cbA);
      fireEvent.click(cbB);
      fireEvent.click(cbA);

      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      fireEvent.change(box, { target: { value: 'Central\nLibrary' } });
      await waitFor(() => expect(srv.answers.get(3)).toBe('Central\nLibrary'), { timeout: 2500 });

      fireEvent.change(box, { target: { value: '' } });
      fireEvent.blur(box);
      await waitFor(() => expect(srv.answers.get(3)).toBe(''), { timeout: 2000 });

      const revealBtn = screen.queryAllByRole('button', { name: /Kiểm tra/i })[0];
      let feedbackText = '';
      if (revealBtn) {
        fireEvent.click(revealBtn);
        await screen.findByText('Người nói rủ cả hai bạn.');
        feedbackText = (document.querySelector('.programme-question-feedback')?.textContent || '').trim();
      }

      await waitFor(() => expect(srv.answers.get(1)).toBe('B'));
      await waitFor(() => expect(srv.answers.get(2)).toBe('B'));
      const snap = srv.snapshot();
      unmount();
      cleanup();
      return { snap, audioSrc, options, feedbackText };
    };

    const oldRun = await runOne(false);
    const newRun = await runOne(true);
    expect(newRun.audioSrc).toBe(oldRun.audioSrc);
    expect(newRun.audioSrc).toBe('https://audio.test/lp-880.wav');
    expect(newRun.options).toEqual(oldRun.options);
    expect(newRun.snap).toEqual(oldRun.snap);
    expect(newRun.snap.finalAnswers).toEqual({ 1: 'B', 2: 'B', 3: '' });
    if (oldRun.feedbackText) {
      expect(newRun.feedbackText).toBe(oldRun.feedbackText);
      expect(newRun.feedbackText).toContain('Người nói rủ cả hai bạn.');
      expect(newRun.feedbackText).toContain('Tham chiếu');
    }
  });

  it('Immediate submit after typing last answer (leading/trailing spaces, curly quotes, newline): flushes verbatim BEFORE exact submit path/body in BOTH rooms', async () => {
    const runImmediateSubmit = async (roomOn: boolean) => {
      const srv = new LpFakeServer();
      const assignMock = vi.fn();
      vi.stubGlobal('location', { ...window.location, assign: assignMock, replace: vi.fn() });
      const { unmount } = await mountLp(roomOn, srv);

      fireEvent.click(screen.getByRole('radio', { name: /Cả hai bạn/ }));
      await waitFor(() => expect(srv.answers.get(1)).toBe('A'));

      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      // Type WITHOUT blur and WITHOUT waiting for the 650ms autosave timer
      fireEvent.change(box, { target: { value: TRICKY_TEXT } });
      expect(srv.answers.get(3)).toBeUndefined();

      await clickSubmit(roomOn);
      await waitFor(() => expect(srv.submitCalls).toBe(1), { timeout: 2500 });

      const lastQ3PatchIdx = srv.requestLog.reduce(
        (acc, entry, idx) => (
          entry.method === 'PATCH'
          && entry.url === ANSWERS_PATH
          && (entry.body as { q_num?: number; user_answer?: string })?.q_num === 3
          && (entry.body as { user_answer?: string })?.user_answer === TRICKY_TEXT
            ? idx
            : acc
        ),
        -1,
      );
      const submitIdx = srv.requestLog.findIndex((entry) => entry.method === 'POST' && entry.url.includes('/submit'));

      const snap = srv.snapshot();
      const navTarget = assignMock.mock.calls[0]?.[0];
      unmount();
      cleanup();
      return { snap, lastQ3PatchIdx, submitIdx, navTarget };
    };

    const oldRun = await runImmediateSubmit(false);
    const newRun = await runImmediateSubmit(true);

    expect(oldRun.snap.submitPaths).toEqual([SUBMIT_PATH]);
    expect(newRun.snap.submitPaths).toEqual([SUBMIT_PATH]);
    expect(oldRun.snap.submitBodies).toEqual([{}]);
    expect(newRun.snap.submitBodies).toEqual([{}]);
    expect(oldRun.lastQ3PatchIdx).toBeGreaterThanOrEqual(0);
    expect(oldRun.lastQ3PatchIdx).toBeLessThan(oldRun.submitIdx);
    expect(newRun.lastQ3PatchIdx).toBeGreaterThanOrEqual(0);
    expect(newRun.lastQ3PatchIdx).toBeLessThan(newRun.submitIdx);
    expect(oldRun.snap.finalAnswers[3]).toBe(TRICKY_TEXT);
    expect(newRun.snap.finalAnswers[3]).toBe(TRICKY_TEXT);
    expect(newRun.snap).toEqual(oldRun.snap);
    expect(newRun.navTarget).toBe(oldRun.navTarget);
  });

  it('Reload with unsaved answer keeps local copy on pagehide and restores verbatim to server in BOTH rooms', async () => {
    const runReload = async (roomOn: boolean) => {
      const srv = new LpFakeServer();
      let online = true;
      vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);

      // Phase 1: answer while offline, fire pagehide, unmount (simulate reload)
      const first = await mountLp(roomOn, srv, true);
      online = false;
      srv.offline = true;
      act(() => { window.dispatchEvent(new Event('offline')); });

      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      fireEvent.change(box, { target: { value: TRICKY_TEXT } });
      fireEvent.blur(box);
      await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      expect(srv.answers.get(3)).toBeUndefined();
      expect(window.localStorage.length).toBeGreaterThan(0);
      first.unmount();
      cleanup();

      // Phase 2: remount with network back online, WITHOUT clearing localStorage
      online = true;
      srv.offline = false;
      const second = await mountLp(roomOn, srv, false);
      await waitFor(() => expect(srv.answers.get(3)).toBe(TRICKY_TEXT), { timeout: 2500 });
      const snap = srv.snapshot();
      const inputValue = (screen.getByPlaceholderText('Nhập câu trả lời của bạn') as HTMLTextAreaElement).value;
      second.unmount();
      cleanup();
      return { snap, inputValue };
    };

    const oldRun = await runReload(false);
    const newRun = await runReload(true);
    expect(oldRun.inputValue).toBe(TRICKY_TEXT);
    expect(newRun.inputValue).toBe(TRICKY_TEXT);
    expect(oldRun.snap.finalAnswers[3]).toBe(TRICKY_TEXT);
    expect(newRun.snap.finalAnswers[3]).toBe(TRICKY_TEXT);
    expect(newRun.snap).toEqual(oldRun.snap);
  });

  it('Fault offline->online (NO extra click) AND 503 retry work in BOTH old and new rooms', async () => {
    const runOfflineOnline = async (roomOn: boolean) => {
      const srv = new LpFakeServer();
      let online = true;
      vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
      const { unmount } = await mountLp(roomOn, srv);

      online = false;
      srv.offline = true;
      act(() => { window.dispatchEvent(new Event('offline')); });
      fireEvent.click(screen.getByRole('radio', { name: /Cả hai bạn/ }));
      await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
      expect(srv.answers.get(1)).toBeUndefined();

      online = true;
      srv.offline = false;
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(srv.answers.get(1)).toBe('A'), { timeout: 2500 });

      // Transient 503 on Q3 recovers on online event without losing verbatim text
      srv.failOnce();
      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      fireEvent.change(box, { target: { value: TRICKY_TEXT } });
      fireEvent.blur(box);
      await waitFor(() => expect(srv.writePaths.filter((p) => p === `PATCH ${ANSWERS_PATH}`).length).toBeGreaterThanOrEqual(3), { timeout: 2000 });
      expect(srv.answers.get(3)).toBeUndefined();
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(srv.answers.get(3)).toBe(TRICKY_TEXT), { timeout: 2500 });

      const snap = srv.snapshot();
      unmount();
      cleanup();
      return snap;
    };

    const oldSnap = await runOfflineOnline(false);
    const newSnap = await runOfflineOnline(true);
    expect(newSnap).toEqual(oldSnap);
    expect(newSnap.finalAnswers).toEqual({ 1: 'A', 3: TRICKY_TEXT });
  });

  it('Out-of-order PATCH responses keep the latest verbatim answer in BOTH rooms', async () => {
    const runOutOfOrder = async (roomOn: boolean) => {
      const srv = new LpFakeServer();
      let releaseFirst!: () => void;
      let firstStarted = false;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });

      srv.setPatchHook(async (body, apply) => {
        if (body.q_num === 3 && body.user_answer === 'older value' && !firstStarted) {
          firstStarted = true;
          await firstGate;
        }
        apply();
      });

      const { unmount } = await mountLp(roomOn, srv);
      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      fireEvent.change(box, { target: { value: 'older value' } });
      fireEvent.blur(box);
      await waitFor(() => expect(firstStarted).toBe(true), { timeout: 1500 });

      fireEvent.change(box, { target: { value: TRICKY_TEXT } });
      fireEvent.blur(box);
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      releaseFirst();

      await waitFor(() => expect(srv.answers.get(3)).toBe(TRICKY_TEXT), { timeout: 2500 });
      const snap = srv.snapshot();
      unmount();
      cleanup();
      return snap;
    };

    const oldSnap = await runOutOfOrder(false);
    const newSnap = await runOutOfOrder(true);
    expect(newSnap.finalAnswers[3]).toBe(TRICKY_TEXT);
    expect(newSnap).toEqual(oldSnap);
  });

  it(`Seeded dual-room episodes (${LP_SEED_COUNT} seeds, CI default 4 < 20s) match finalAnswers, writePaths & submit`, async () => {
    const runSeed = async (roomOn: boolean, seed: number) => {
      const rng = mulberry32(seed);
      const srv = new LpFakeServer();
      const { unmount } = await mountLp(roomOn, srv);

      const pickB = rng() > 0.5;
      fireEvent.click(screen.getByRole('radio', { name: /Cả hai bạn/ }));
      if (pickB) fireEvent.click(screen.getByRole('radio', { name: /Chỉ mình Ben/ }));

      const cbA = screen.getByRole('checkbox', { name: /Viết tên riêng/ });
      const cbB = screen.getByRole('checkbox', { name: /Đọc bảng giá/ });
      fireEvent.click(cbA);
      if (rng() > 0.4) fireEvent.click(cbB);
      if (rng() > 0.5) fireEvent.click(cbA);

      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      const val = rng() > 0.35 ? `  “Room ${seed % 100}”\nline  ` : '';
      fireEvent.change(box, { target: { value: 'initial' } });
      fireEvent.change(box, { target: { value: val } });
      // Do NOT blur on odd seeds so immediate submit flush is also exercised!
      if (seed % 2 === 0) fireEvent.blur(box);

      await clickSubmit(roomOn);
      await waitFor(() => expect(srv.submitCalls).toBe(1), { timeout: 2500 });
      expect(srv.answers.get(1)).toBe(pickB ? 'B' : 'A');
      expect(srv.answers.get(3)).toBe(val);
      const snap = srv.snapshot();
      unmount();
      cleanup();
      return snap;
    };

    for (let i = 0; i < LP_SEED_COUNT; i += 1) {
      const seed = 881001 + i;
      const oldSnap = await runSeed(false, seed);
      const newSnap = await runSeed(true, seed);
      expect(newSnap).toEqual(oldSnap);
    }
  });
});
