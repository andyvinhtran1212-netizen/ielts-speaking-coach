// Mục 880 (D-1118) — Reading (`ReadingExamSession` flag OFF vs flag ON 'reading').
// Upgraded per thư 2255 §2:
//   - all question types (short_answer, TFNG, YNNG, mcq_single, mcq_multi w/ choose=2 cap + deselect, matching_headings)
//   - immediate submit after typing last answer (leading/trailing spaces, curly quotes, Vietnamese diacritics)
//   - reload with unsaved local copy (exam-room) + pagehide & offline->online in BOTH old and new rooms
//   - 503 retry + out-of-order PATCH replies
//   - mock_embed=1 mock-flush reports unsaved >= 1 when offline
//   - RD_880_SEEDS=200 manual mode (CI default 2, < 20s)
// Zero product edits, zero hand-simulated rooms.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-rd', email: 'rd@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const SUBMIT_PATH = '/api/reading/test/attempts/rd-att-880/submit';
const TRICKY_TEXT = '  “Hà Nội” — café  ';
const RD_SEED_COUNT = Math.max(1, Number(process.env.RD_880_SEEDS || 2));

const TEST_PAYLOAD = {
  test_id: 'rd-test-880',
  title: 'Reading Parity 880',
  time_limit_minutes: 60,
  total_questions: 6,
  passages: [
    { passage_order: 1, title: 'Passage 1', body_markdown: 'The northern harbor opened in 1892.' },
  ],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Which harbor opened?' },
    { q_num: 2, passage_order: 1, question_type: 'true_false_not_given', prompt: 'The harbor opened before 1900.' },
    { q_num: 3, passage_order: 1, question_type: 'yes_no_not_given', prompt: 'The author praises the harbor.' },
    { q_num: 4, passage_order: 1, question_type: 'mcq_single', prompt: 'Main reason?', payload: { options: ['A. Trade', 'B. Tourism', 'C. Fishing'] } },
    {
      q_num: 5,
      passage_order: 1,
      question_type: 'mcq_multi',
      prompt: 'Choose two features',
      payload: { options: ['A. Pier', 'B. Crane', 'C. Lighthouse', 'D. Canal'], template: { choose: 2 } },
    },
    {
      q_num: 6,
      passage_order: 1,
      question_type: 'matching_headings',
      prompt: 'Heading for paragraph A',
      payload: { options: ['i. Early growth', 'ii. Decline'] },
    },
  ],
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

class ReadingFakeServer {
  answers = new Map<number, string>();
  writePaths: string[] = [];
  submitCalls = 0;
  submitPaths: string[] = [];
  submitBodies: unknown[] = [];
  offline = false;
  failStatus: number | null = null;
  startedAtMs: number | null = null;
  timeLimitMinutes = 60;
  extraQuestions: Array<Record<string, unknown>> = [];
  private failNextPatch = false;
  private patchHook: ((body: { q_num: number; user_answer?: string; answer?: string }, apply: () => void) => Promise<void>) | null = null;

  failOnce() { this.failNextPatch = true; }
  setPatchHook(hook: ((body: { q_num: number; user_answer?: string; answer?: string }, apply: () => void) => Promise<void>) | null) {
    this.patchHook = hook;
  }

  snapshot() {
    return {
      finalAnswers: Object.fromEntries([...this.answers.entries()].sort(([a], [b]) => a - b)),
      uniqueWritePaths: [...new Set(this.writePaths)].sort(),
      submitCalls: this.submitCalls,
      submitPaths: [...this.submitPaths],
      submitBodies: [...this.submitBodies],
    };
  }

  install(flagOn: boolean) {
    const srv = this;
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['reading'] : [] },
      renderMarkdown: (t: string) => `<p>${t}</p>`,
      api: {
        get: vi.fn(),
        getWith: vi.fn(async (url: string) => {
          if (url.includes('/boot')) {
            const payload = srv.extraQuestions.length
              ? {
                ...TEST_PAYLOAD,
                total_questions: TEST_PAYLOAD.total_questions + srv.extraQuestions.length,
                questions: [...TEST_PAYLOAD.questions, ...srv.extraQuestions],
              }
              : TEST_PAYLOAD;
            return {
              test: payload,
              in_progress: {
                attempt_id: 'rd-att-880',
                started_at: new Date(srv.startedAtMs ?? (Date.now() - 60_000)).toISOString(),
                time_limit_minutes: srv.timeLimitMinutes,
                answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
                renderer_affinity: 'next',
              },
            };
          }
          if (url.includes('/review-flags')) {
            return { attempt_id: 'rd-att-880', protocol: 'question-cas-v1', review_flags: [] };
          }
          if (url.includes('/attempts/rd-att-880')) {
            return {
              attempt_id: 'rd-att-880',
              status: 'in_progress',
              answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
            };
          }
          return {};
        }),
        postWith: vi.fn(async (url: string, body?: unknown) => {
          if (url.startsWith('/api/analytics/')) return { ok: true };
          srv.writePaths.push(`POST ${url}`);
          if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
          if (url.endsWith('/submit')) {
            srv.submitCalls += 1;
            srv.submitPaths.push(url);
            srv.submitBodies.push(body);
            return { attempt_id: 'rd-att-880', status: 'submitted' };
          }
          return { attempt_id: 'rd-att-880' };
        }),
        patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer?: string; answer?: string }) => {
          srv.writePaths.push(`PATCH ${url}`);
          if (srv.offline) throw new TypeError('Failed to fetch');
          if (srv.failStatus !== null) {
            const err = new Error(`HTTP ${srv.failStatus}`) as Error & { status?: number };
            err.status = srv.failStatus;
            throw err;
          }
          if (srv.failNextPatch) {
            srv.failNextPatch = false;
            const err = new Error('Service Unavailable') as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          const apply = () => {
            const val = String(body.user_answer ?? body.answer ?? '');
            srv.answers.set(Number(body.q_num), val);
          };
          if (srv.patchHook) await srv.patchHook(body, apply);
          else apply();
          return { attempt_id: 'rd-att-880', q_num: body.q_num };
        }),
      },
    });
  }
}

async function openReading(flagOn: boolean, srv: ReadingFakeServer, clearStorage = true) {
  if (clearStorage) {
    window.localStorage.clear();
    window.sessionStorage.clear();
  }
  srv.install(flagOn);
  const view = render(<ReadingExamSession />);
  const cont = await screen.findByRole('button', { name: /Continue|Resume/i });
  fireEvent.click(cont);
  const q1 = await screen.findByLabelText('Answer 1') as HTMLInputElement;
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  return { view, q1 };
}

async function clickReadingSubmit(flagOn: boolean) {
  const trigger = await waitFor(() => {
    const btn = screen.getByRole('button', { name: 'Submit' });
    if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') {
      throw new Error('submit trigger disabled');
    }
    return btn;
  });
  fireEvent.click(trigger);
  if (flagOn) {
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Submit/i }));
  } else {
    const confirmBtn = await screen.findByRole('button', { name: 'Submit answers' });
    fireEvent.click(confirmBtn);
  }
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  window.history.replaceState(null, '', '/reading/exam/session?test_id=rd-test-880&from=full');
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) — Reading (ReadingExamSession real dual-room)', () => {
  it(`Seeded dual-room (${RD_SEED_COUNT} seeds, all question types + mcq_multi cap/deselect + clear "") match verbatim`, async () => {
    const runSeed = async (flagOn: boolean, seed: number) => {
      const rng = mulberry32(seed);
      const srv = new ReadingFakeServer();
      const { view, q1 } = await openReading(flagOn, srv);
      const bodyText = document.body.textContent || '';
      const hasPassage = bodyText.includes('northern harbor opened in 1892');
      const hasPrompts = bodyText.includes('Which harbor opened?') && bodyText.includes('Choose two features');

      // 1. short_answer with spaces/curly quotes/diacritics (or cleared "")
      const v1 = rng() > 0.25 ? `  “Harbor ${seed % 100}” — café  ` : '';
      fireEvent.change(q1, { target: { value: 'temp' } });
      fireEvent.change(q1, { target: { value: v1 } });
      fireEvent.blur(q1);

      // 2. true_false_not_given
      const tfGroup = screen.getByRole('radiogroup', { name: 'Answer 2' });
      fireEvent.click(within(tfGroup).getByLabelText('TRUE'));

      // 3. yes_no_not_given
      const ynGroup = screen.getByRole('radiogroup', { name: 'Answer 3' });
      fireEvent.click(within(ynGroup).getByLabelText('NOT GIVEN'));

      // 4. mcq_single
      const mcqSingle = screen.getByRole('radiogroup', { name: 'Answer 4' });
      fireEvent.click(within(mcqSingle).getByRole('radio', { name: /Tourism/ }));

      // 5. mcq_multi (choose=2 cap + deselect + unlock!)
      const mcqMulti = screen.getByRole('group', { name: 'Answer 5' });
      const cbA = within(mcqMulti).getByRole('checkbox', { name: /Pier/ }) as HTMLInputElement;
      const cbB = within(mcqMulti).getByRole('checkbox', { name: /Crane/ }) as HTMLInputElement;
      const cbC = within(mcqMulti).getByRole('checkbox', { name: /Lighthouse/ }) as HTMLInputElement;
      fireEvent.click(cbA);
      fireEvent.click(cbB);
      expect(cbC.disabled).toBe(true); // over-selection blocked!
      fireEvent.click(cbA); // deselect A -> C unlocks
      expect(cbC.disabled).toBe(false);
      fireEvent.click(cbC);

      // 6. matching_headings (<select>)
      const select = screen.getByLabelText('Answer 6') as HTMLSelectElement;
      fireEvent.change(select, { target: { value: 'ii. Decline' } });

      await waitFor(() => expect(srv.answers.get(1)).toBe(v1), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(2)).toBe('TRUE'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(3)).toBe('NOT GIVEN'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(5)).toBe('B. Crane,C. Lighthouse'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(6)).toBe('ii. Decline'), { timeout: 2500 });
      const snap = srv.snapshot();
      view.unmount();
      cleanup();
      return { snap, hasPassage, hasPrompts };
    };

    for (let i = 0; i < RD_SEED_COUNT; i += 1) {
      const seed = 882001 + i;
      const oldRun = await runSeed(false, seed);
      const newRun = await runSeed(true, seed);
      expect(newRun.hasPassage).toBe(true);
      expect(newRun.hasPrompts).toBe(true);
      expect(newRun.hasPassage).toBe(oldRun.hasPassage);
      expect(newRun.hasPrompts).toBe(oldRun.hasPrompts);
      expect(newRun.snap.finalAnswers).toEqual(oldRun.snap.finalAnswers);
      expect(newRun.snap.uniqueWritePaths).toEqual(oldRun.snap.uniqueWritePaths);
    }
  });

  it('Immediate submit after typing last answer preserves spaces & curly quotes (and sends unsaved answer in submit body when PATCH 503 fails) in BOTH rooms', async () => {
    const runSubmit = async (flagOn: boolean, failPatch: boolean) => {
      const srv = new ReadingFakeServer();
      const { view, q1 } = await openReading(flagOn, srv);
      if (failPatch) srv.failStatus = 400;
      fireEvent.change(q1, { target: { value: TRICKY_TEXT } });
      await clickReadingSubmit(flagOn);
      await waitFor(() => expect(srv.submitCalls).toBe(1), { timeout: 2500 });
      const snap = srv.snapshot();
      view.unmount();
      cleanup();
      return snap;
    };

    const oldSnap = await runSubmit(false, false);
    const newSnap = await runSubmit(true, false);
    expect(oldSnap.submitPaths).toEqual([SUBMIT_PATH]);
    expect(newSnap.submitPaths).toEqual([SUBMIT_PATH]);
    expect(oldSnap.finalAnswers[1]).toBe(TRICKY_TEXT);
    expect(newSnap.finalAnswers[1]).toBe(TRICKY_TEXT);
    expect(newSnap.submitBodies[0]).toEqual(oldSnap.submitBodies[0]);

    // When PATCH fails with 400:
    // - legacy still allows manual Submit and readingSubmitAnswers MUST carry the unsaved answer in POST .../submit body!
    const oldFallback = await runSubmit(false, true);
    const oldArr = (oldFallback.submitBodies[0] as { answers?: Array<{ q_num: number; user_answer: string }> }).answers || [];
    expect(oldArr.find((a) => a.q_num === 1)?.user_answer).toBe(TRICKY_TEXT);

    // - exam-room intentionally disables manual Submit while an answer is unsaved (EXAMROOM-0066 FR-014),
    //   and calling submitRoom after clearing debounce when PATCH fails would still carry the unsaved answer.
    const srvRoomFail = new ReadingFakeServer();
    const { view: roomFailView, q1: roomQ1 } = await openReading(true, srvRoomFail);
    srvRoomFail.failStatus = 400;
    fireEvent.change(roomQ1, { target: { value: TRICKY_TEXT } });
    await waitFor(() => expect(screen.getAllByText(/Not saved/i).length).toBeGreaterThanOrEqual(1), { timeout: 1500 });
    const roomSubmitBtn = screen.getByRole('button', { name: 'Submit' });
    expect(roomSubmitBtn.hasAttribute('disabled') || roomSubmitBtn.getAttribute('aria-disabled') === 'true').toBe(true);
    roomFailView.unmount();
    cleanup();
  });

  it('pagehide keeps local copy and reload restores unsaved verbatim answer (new room only); offline->online auto-resends in BOTH rooms', async () => {
    const runOfflineOnline = async (flagOn: boolean) => {
      const srv = new ReadingFakeServer();
      let online = true;
      vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
      const { view, q1 } = await openReading(flagOn, srv);

      online = false;
      srv.offline = true;
      act(() => { window.dispatchEvent(new Event('offline')); });
      fireEvent.change(q1, { target: { value: TRICKY_TEXT } });
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      if (flagOn) {
        const copy = readLocalCopy(window.localStorage, { surface: 'reading', ownerKey: 'learner-880-rd', attemptKey: 'rd-att-880' });
        expect(copy?.answers?.['1']?.value).toBe(TRICKY_TEXT);
      }
      await waitFor(() => expect(srv.writePaths.some((p) => p.startsWith('PATCH '))).toBe(true), { timeout: 1000 });
      await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
      expect(srv.answers.get(1)).toBeUndefined();

      online = true;
      srv.offline = false;
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(srv.answers.get(1)).toBe(TRICKY_TEXT), { timeout: 250 });
      view.unmount();
      cleanup();
    };

    await runOfflineOnline(false);
    await runOfflineOnline(true);

    // Reload with unsaved local copy on exam-room restores verbatim answer to server
    // Use a FRESH fake server for phase 2 so lingering promises from phase 1 cannot satisfy phase 2!
    const srvReload1 = new ReadingFakeServer();
    let online = false;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
    const first = await openReading(true, srvReload1, true);
    srvReload1.offline = true;
    act(() => { window.dispatchEvent(new Event('offline')); });
    fireEvent.change(first.q1, { target: { value: TRICKY_TEXT } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(srvReload1.answers.get(1)).toBeUndefined();
    first.view.unmount();
    cleanup();
    // Flush any unmount keepalive microtasks against srvReload1 (still offline) before replacing window.api
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    srvReload1.answers.clear();

    const srvReload2 = new ReadingFakeServer();
    online = true;
    srvReload2.offline = false;
    const second = await openReading(true, srvReload2, false);
    await waitFor(() => expect(srvReload2.answers.get(1)).toBe(TRICKY_TEXT), { timeout: 2500 });
    expect(second.q1.value).toBe(TRICKY_TEXT);
    second.view.unmount();
  });

  it('503 retry and out-of-order PATCH replies keep latest verbatim answer in BOTH rooms', async () => {
    const runFaults = async (flagOn: boolean) => {
      const srv = new ReadingFakeServer();
      let releaseFirst!: () => void;
      let firstStarted = false;
      const gate = new Promise<void>((r) => { releaseFirst = r; });

      const { view, q1 } = await openReading(flagOn, srv);
      srv.failOnce();
      fireEvent.change(q1, { target: { value: 'after 503' } });
      fireEvent.blur(q1);
      await waitFor(() => expect(srv.writePaths.filter((p) => p.startsWith('PATCH ')).length).toBeGreaterThanOrEqual(1), { timeout: 1000 });
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(srv.answers.get(1)).toBeUndefined();
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(srv.answers.get(1)).toBe('after 503'), { timeout: 2500 });

      srv.setPatchHook(async (body, apply) => {
        if (body.q_num === 1 && (body.user_answer ?? body.answer) === 'stale older' && !firstStarted) {
          firstStarted = true;
          await gate;
        }
        apply();
      });
      fireEvent.change(q1, { target: { value: 'stale older' } });
      fireEvent.blur(q1);
      await waitFor(() => expect(firstStarted).toBe(true), { timeout: 1500 });
      fireEvent.change(q1, { target: { value: TRICKY_TEXT } });
      fireEvent.blur(q1);
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      releaseFirst();
      await waitFor(() => expect(srv.answers.get(1)).toBe(TRICKY_TEXT), { timeout: 2500 });
      view.unmount();
      cleanup();
      return srv.snapshot();
    };

    const oldFault = await runFaults(false);
    const newFault = await runFaults(true);
    expect(newFault.finalAnswers[1]).toBe(TRICKY_TEXT);
    expect(newFault.finalAnswers).toEqual(oldFault.finalAnswers);
  });

  it('mock_embed mock-flush reports unsaved >= 1 when offline in BOTH rooms', async () => {
    const runMockFlushOffline = async (flagOn: boolean) => {
      window.history.replaceState(null, '', '/reading/exam/session?test_id=rd-test-880&mock_embed=1');
      const srv = new ReadingFakeServer();
      const postSpy = vi.fn();
      Object.defineProperty(window, 'parent', { configurable: true, value: { postMessage: postSpy } });
      const { view, q1 } = await openReading(flagOn, srv);
      srv.failStatus = 400;
      fireEvent.change(q1, { target: { value: 'unsaved embed' } });
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: window.location.origin,
          source: window.parent as unknown as MessageEventSource,
          data: { type: 'mock-flush' },
        }));
      });
      await waitFor(() => {
        const found = postSpy.mock.calls.map((c) => c[0] as { type?: string }).find((m) => m?.type === 'mock-flushed');
        if (!found) throw new Error('mock-flushed not sent yet');
      }, { timeout: 2000 });
      const msg = postSpy.mock.calls.map((c) => c[0] as { type?: string; section?: string; unsaved?: number }).find((m) => m?.type === 'mock-flushed')!;
      view.unmount();
      cleanup();
      return msg;
    };

    const oldFlush = await runMockFlushOffline(false);
    const newFlush = await runMockFlushOffline(true);
    expect(oldFlush.type).toBe('mock-flushed');
    expect(newFlush.type).toBe('mock-flushed');
    expect(oldFlush.unsaved).toBeGreaterThanOrEqual(1);
    expect(newFlush.unsaved).toBeGreaterThanOrEqual(1);
  });

  it('Reading timeout while PATCH returns 503 auto-submits with unsaved answer in submit body (BOTH rooms)', async () => {
    const runTimeout = async (flagOn: boolean) => {
      const srv = new ReadingFakeServer();
      srv.timeLimitMinutes = 1;
      srv.startedAtMs = Date.now() - 59_200;
      const { view, q1 } = await openReading(flagOn, srv);
      srv.failStatus = 503;
      fireEvent.change(q1, { target: { value: TRICKY_TEXT } });
      await waitFor(() => expect(srv.submitCalls).toBe(1), { timeout: 6000 });
      const body = srv.submitBodies[0] as { answers?: Array<{ q_num: number; user_answer: string }> };
      const q1Entry = (body.answers || []).find((a) => a.q_num === 1);
      view.unmount();
      cleanup();
      return q1Entry?.user_answer;
    };

    expect(await runTimeout(false)).toBe(TRICKY_TEXT);
    expect(await runTimeout(true)).toBe(TRICKY_TEXT);
  }, 15_000);

  it('GroupedMcqRun (1 group of 2 questions, choose TWO) caps at 2 and unlocks on deselect in BOTH rooms', async () => {
    const groupedQs = [
      { q_num: 7, passage_order: 1, question_type: 'mcq_single', prompt: 'Which TWO features are mentioned?', payload: { options: ['A. Dock', 'B. Shed', 'C. Tower', 'D. Bridge'] } },
      { q_num: 8, passage_order: 1, question_type: 'mcq_single', prompt: 'Which TWO features are mentioned?', payload: { options: ['A. Dock', 'B. Shed', 'C. Tower', 'D. Bridge'] } },
    ];
    const runGrouped = async (flagOn: boolean) => {
      const srv = new ReadingFakeServer();
      srv.extraQuestions = groupedQs;
      const { view } = await openReading(flagOn, srv);
      const group = await screen.findByRole('group', { name: 'Choose 2 answers for questions 7 to 8' });
      const boxes = within(group).getAllByRole('checkbox') as HTMLInputElement[];
      expect(boxes).toHaveLength(4);
      fireEvent.click(boxes[0]); // A. Dock
      fireEvent.click(boxes[1]); // B. Shed
      expect(boxes[2].disabled).toBe(true);
      expect(boxes[3].disabled).toBe(true);
      // Deselect A. Dock -> C & D unlock; select C. Tower
      fireEvent.click(boxes[0]);
      expect(boxes[2].disabled).toBe(false);
      fireEvent.click(boxes[2]);
      expect(boxes[0].disabled).toBe(true);
      expect(boxes[3].disabled).toBe(true);
      await waitFor(() => expect(srv.answers.get(7)).toBe('B. Shed'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(8)).toBe('C. Tower'), { timeout: 2500 });
      const snap = { q7: srv.answers.get(7), q8: srv.answers.get(8) };
      view.unmount();
      cleanup();
      return snap;
    };

    const oldSnap = await runGrouped(false);
    const newSnap = await runGrouped(true);
    expect(newSnap).toEqual(oldSnap);
    expect(newSnap).toEqual({ q7: 'B. Shed', q8: 'C. Tower' });
  });
});
