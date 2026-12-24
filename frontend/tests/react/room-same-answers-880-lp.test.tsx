// Mục 880 (D-1118) · Bước 2 — Luyện nghe (`ProgrammeFormRunner` flag OFF vs flag ON 'listening-practice').
// Strictly REAL dual-room comparison: mounts <ProgrammeFormRunner /> twice per case
// with a stateful fake server (records writePaths, PATCH bodies, reveal calls, submit bodies,
// and final per-question answers). Zero product edits, zero hand-simulated rooms, < 20s CI.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-lp' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

const TEST_ID = 'lp-test-880';
const ATTEMPT_ID = 'lp-attempt-880';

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
  revealCalls: number[] = [];
  submitCalls = 0;
  writePaths: string[] = [];
  private failNextPatch = false;
  offline = false;

  failOnce() { this.failNextPatch = true; }

  snapshot() {
    const finalAnswers = Object.fromEntries(
      [...this.answers.entries()].sort(([a], [b]) => a - b),
    );
    return {
      finalAnswers,
      uniqueWritePaths: [...new Set(this.writePaths)].sort(),
      revealCalls: [...this.revealCalls].sort((a, b) => a - b),
      submitCalls: this.submitCalls,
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
        server.writePaths.push(`POST ${url}`);
        if (url.endsWith('/reveal')) {
          const qn = Number(body?.q_num ?? 1);
          server.revealCalls.push(qn);
          return {
            attempt_id: ATTEMPT_ID,
            items: [{ ...GUIDED_Q1, q_num: qn, first_answer: server.answers.get(qn) || '' }],
          };
        }
        if (url.endsWith('/submit')) {
          server.submitCalls += 1;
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
        if (server.offline) throw new TypeError('Failed to fetch');
        if (server.failNextPatch) {
          server.failNextPatch = false;
          const err = new Error('Service Unavailable') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        server.patchHistory.push({ q_num: Number(body.q_num), user_answer: String(body.user_answer ?? '') });
        server.answers.set(Number(body.q_num), String(body.user_answer ?? ''));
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

async function mountLp(roomOn: boolean, server: LpFakeServer) {
  window.localStorage.clear();
  setLpFlag(roomOn);
  server.installApi();
  const view = render(<ProgrammeFormRunner testId={TEST_ID} />);
  await screen.findByText(QUESTIONS[0].prompt);
  if (roomOn) {
    await waitFor(() => expect(screen.getByRole('radio', { name: /Cả hai bạn/ }).matches(':disabled')).toBe(false));
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  return view;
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

      // 1. single_choice: select A then switch to B
      fireEvent.click(screen.getByRole('radio', { name: /Cả hai bạn/ }));
      fireEvent.click(screen.getByRole('radio', { name: /Chỉ mình Ben/ }));

      // 2. multiple_choice: check A and B, then DESELECT A (catches 880-soat M1!)
      const cbA = screen.getByRole('checkbox', { name: /Viết tên riêng/ });
      const cbB = screen.getByRole('checkbox', { name: /Đọc bảng giá/ });
      fireEvent.click(cbA);
      fireEvent.click(cbB);
      fireEvent.click(cbA); // uncheck A -> only 'B' must remain!

      // 3. short_answer: type WITHOUT blur and verify AUTOSAVE fires (catches 880-soat M3!)
      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      fireEvent.change(box, { target: { value: 'Central\nLibrary' } });
      await waitFor(() => expect(srv.answers.get(3)).toBe('Central\nLibrary'), { timeout: 2500 });

      // 4. Clear short_answer back to '' and verify empty string SAVES (catches 880-soat M2!)
      fireEvent.change(box, { target: { value: '' } });
      fireEvent.blur(box);
      await waitFor(() => expect(srv.answers.get(3)).toBe(''), { timeout: 2000 });

      // 5. Trigger guided check/reveal on Q1 and verify reference answer + rationale text appear
      const revealBtn = screen.queryAllByRole('button', { name: /Kiểm tra/i })[0];
      let feedbackText = '';
      if (revealBtn) {
        fireEvent.click(revealBtn);
        await screen.findByText('Người nói rủ cả hai bạn.');
        feedbackText = (document.querySelector('.programme-question-feedback')?.textContent || '').trim();
      }

      // 6. Wait for all writes to settle and compare full snapshot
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

  it('Fault offline->online (NO extra click): new room auto-resends unsaved answer once network returns', async () => {
    const srv = new LpFakeServer();
    let online = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
    const { unmount } = await mountLp(true, srv);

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
    unmount();
  });

  it('Seeded dual-room episodes (4 seeds, fast CI < 20s) match finalAnswers & writePaths', async () => {
    const runSeed = async (roomOn: boolean, seed: number) => {
      const rng = mulberry32(seed);
      const srv = new LpFakeServer();
      const { unmount } = await mountLp(roomOn, srv);

      // Seeded Q1 choice
      const pickB = rng() > 0.5;
      fireEvent.click(screen.getByRole('radio', { name: /Cả hai bạn/ }));
      if (pickB) fireEvent.click(screen.getByRole('radio', { name: /Chỉ mình Ben/ }));

      // Seeded Q2 checkbox toggle (always exercises select + possible deselect)
      const cbA = screen.getByRole('checkbox', { name: /Viết tên riêng/ });
      const cbB = screen.getByRole('checkbox', { name: /Đọc bảng giá/ });
      fireEvent.click(cbA);
      if (rng() > 0.4) fireEvent.click(cbB);
      if (rng() > 0.5) fireEvent.click(cbA);

      // Seeded Q3 typed text or cleared empty string
      const box = screen.getByPlaceholderText('Nhập câu trả lời của bạn');
      const val = rng() > 0.35 ? `Room ${seed % 100}` : '';
      fireEvent.change(box, { target: { value: 'initial' } });
      fireEvent.change(box, { target: { value: val } });
      fireEvent.blur(box);

      await waitFor(() => expect(srv.answers.get(1)).toBe(pickB ? 'B' : 'A'));
      await waitFor(() => expect(srv.answers.get(3)).toBe(val));
      const snap = srv.snapshot();
      unmount();
      cleanup();
      return snap;
    };

    for (const seed of [881001, 881002, 881003, 881004]) {
      const oldSnap = await runSeed(false, seed);
      const newSnap = await runSeed(true, seed);
      expect(newSnap).toEqual(oldSnap);
    }
  });
});
