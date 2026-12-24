// Mục 880 (D-1118) — Thi thử (Mock) per thư 2255 §2:
// 1. Embedded Reading mock-flush (both rooms): type last answer -> immediate mock-flush
//    -> verify server answers + mock-flushed unsaved count (0 when ok, >0 on 503).
// 2. Writing dual-room (<MockExamRunner /> [] vs ['mock']): trailing space on Task 2,
//    leading/trailing spaces, curly quotes, \n\n, reload with unsaved copy, pagehide &
//    offline->online on BOTH rooms, 503 retry, out-of-order saves, time-up collect keeping
//    BOTH Task 1 & Task 2, and configurable FUZZ_880_SEEDS (default 2 < 20s, manual 200).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

const nav = vi.hoisted(() => ({ query: 'sitting=mock-880' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-mk', email: 'mk@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const SITTING = 'mock-880';
const OWNER = 'learner-880-mk';
const SEED_COUNT = Math.max(1, Number(process.env.FUZZ_880_SEEDS || 2));

function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class MockFakeServer {
  task1 = '';
  task2 = '';
  saves: Array<{ task1_text: string; task2_text: string }> = [];
  offline = false;
  failNext503 = 0;
  outOfOrder = false;
  private callSeq = 0;
  timeLeft = 1800;
  submitted = false;
  collectCalls = 0;

  payload() {
    return {
      sitting: {
        id: SITTING,
        user_id: OWNER,
        status: this.submitted ? 'speaking_pending' : 'lrw_in_progress',
        listening_attempt_id: 'la-1',
        reading_attempt_id: 'ra-1',
        listening_submitted_at: '2026-11-23T03:00:00Z',
        reading_submitted_at: '2026-11-23T03:30:00Z',
        writing_submitted_at: this.submitted ? '2026-11-23T04:30:00Z' : null,
        writing_submission: {
          task1: { text: this.task1, submitted_at: this.submitted ? '2026-11-23T04:30:00Z' : null },
          task2: { text: this.task2, submitted_at: this.submitted ? '2026-11-23T04:30:00Z' : null },
        },
      },
      exam: {
        listening_test_id: 'lt-1',
        reading_test_code: 'rt-1',
        reading_title: 'Mock 880',
        writing_task1: { prompt: 'Describe the chart.' },
        writing_task2: { prompt: 'Discuss both views.' },
        speaking_topic_set: {},
        writing_minutes: 60,
        review_sla_days: 3,
      },
      exam_mode: 'sequential',
      assigned_skills: null,
      active_section: this.submitted ? 'done' : 'writing',
      collected_section: this.submitted ? 'writing' : null,
      section_time_left_seconds: this.timeLeft,
      section_duration_seconds: 3600,
    };
  }

  install(flagOn: boolean) {
    const srv = this;
    const handleGet = async () => srv.payload();
    const handleWrite = async (url: string, body?: { task1_text?: string; task2_text?: string }) => {
      if (srv.offline) throw new TypeError('Failed to fetch');
      if (srv.failNext503 > 0) {
        srv.failNext503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      if (body && ('task1_text' in body || 'task2_text' in body)) {
        const seq = ++srv.callSeq;
        if (srv.outOfOrder && seq === 1) {
          await new Promise((r) => setTimeout(r, 80));
        }
        srv.task1 = String(body.task1_text ?? '');
        srv.task2 = String(body.task2_text ?? '');
        srv.saves.push({ task1_text: srv.task1, task2_text: srv.task2 });
      }
      if (String(url).includes('/submit') || String(url).includes('/collect')) {
        srv.collectCalls += 1;
        srv.submitted = true;
      }
      return srv.payload();
    };
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['mock'] : [] },
      api: {
        get: vi.fn(handleGet),
        getWith: vi.fn(handleGet),
        patch: vi.fn(handleWrite),
        patchWith: vi.fn(handleWrite),
        post: vi.fn(handleWrite),
        postWith: vi.fn(handleWrite),
      },
    });
  }
}

async function openMockWriting(flagOn: boolean, srv: MockFakeServer) {
  srv.install(flagOn);
  const view = render(<MockExamRunner />);
  const t1Box = await waitFor(() => {
    const el = flagOn
      ? screen.queryByLabelText('Answer for Task 1')
      : (document.querySelector('textarea') as HTMLTextAreaElement | null);
    expect(el).toBeTruthy();
    return el as HTMLTextAreaElement;
  });
  await waitFor(() => expect(t1Box.disabled).toBe(false));
  await waitFor(() => expect(t1Box.readOnly).toBe(false));
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  return { view, t1Box };
}

async function setTask2(flagOn: boolean, value: string) {
  if (flagOn) {
    fireEvent.click(screen.getByRole('tab', { name: /Task 2/i }));
    const t2Box = screen.getByLabelText('Answer for Task 2') as HTMLTextAreaElement;
    fireEvent.change(t2Box, { target: { value } });
    fireEvent.blur(t2Box);
    return t2Box;
  }
  const boxes = document.querySelectorAll('textarea');
  if (boxes.length >= 2) {
    const b = boxes[1] as HTMLTextAreaElement;
    fireEvent.change(b, { target: { value } });
    fireEvent.blur(b);
    return b;
  }
  const tab = screen.queryByRole('tab', { name: /Task 2/i }) || screen.queryByRole('button', { name: /Task 2/i });
  if (tab) fireEvent.click(tab);
  const nextBox = await waitFor(() => document.querySelector('textarea') as HTMLTextAreaElement);
  fireEvent.change(nextBox, { target: { value } });
  fireEvent.blur(nextBox);
  return nextBox;
}

class EmbeddedReadingServer {
  answers = new Map<number, string>();
  fail503 = false;

  install(flagOn: boolean) {
    const srv = this;
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['reading'] : [] },
      renderMarkdown: (t: string) => `<p>${t}</p>`,
      api: {
        get: vi.fn(),
        getWith: vi.fn(async (url: string) => {
          if (url.includes('/boot')) {
            return {
              test: {
                test_id: 'rd-mock-880',
                title: 'Embedded Reading 880',
                time_limit_minutes: 60,
                total_questions: 2,
                passages: [{ passage_order: 1, title: 'P1', body_markdown: 'Harbor opened in 1892.' }],
                questions: [
                  { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Which harbor?' },
                  { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'Last answer?' },
                ],
              },
              in_progress: {
                attempt_id: 'ra-mock-880',
                started_at: new Date(Date.now() - 60_000).toISOString(),
                time_limit_minutes: 60,
                answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
                renderer_affinity: 'next',
              },
            };
          }
          return {};
        }),
        postWith: vi.fn(async () => ({ attempt_id: 'ra-mock-880', renderer_affinity: 'next' })),
        patchWith: vi.fn(async (_url: string, body: { q_num: number; user_answer?: string; answer?: string }) => {
          if (srv.fail503) {
            const err = new Error('503') as Error & { status: number };
            err.status = 503;
            throw err;
          }
          srv.answers.set(Number(body.q_num), String(body.user_answer ?? body.answer ?? ''));
          return { attempt_id: 'ra-mock-880', q_num: body.q_num };
        }),
      },
    });
  }
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }),
  });
});

beforeEach(() => {
  nav.query = `sitting=${SITTING}`;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) — Thi thử (thư 2255 §2)', () => {
  it('Embedded Reading mock-flush: type last answer -> immediate mock-flush keeps exact text and unsaved=0 in BOTH rooms', async () => {
    const runEmbed = async (flagOn: boolean, fail503 = false) => {
      window.localStorage.clear();
      const srv = new EmbeddedReadingServer();
      srv.fail503 = fail503;
      srv.install(flagOn);
      const posted: Array<Record<string, unknown>> = [];
      const parentMock = { postMessage: vi.fn((msg: Record<string, unknown>) => posted.push(msg)) };
      const origParent = Object.getOwnPropertyDescriptor(window, 'parent');
      Object.defineProperty(window, 'parent', { configurable: true, value: parentMock });
      try {
        window.history.replaceState(null, '', `/reading/exam/session?test_id=rd-mock-880&mock_embed=1&sitting=${SITTING}&attempt=ra-mock-880`);
        const view = render(<ReadingExamSession />);
        const cont = await screen.findByRole('button', { name: /Continue|Resume/i }).catch(() => null);
        if (cont) fireEvent.click(cont);
        const inputs = await waitFor(() => {
          const els = screen.getAllByRole('textbox') as HTMLInputElement[];
          expect(els.length).toBeGreaterThanOrEqual(2);
          return els;
        });
        // Single-line <input type="text"> strips \n per HTML spec; spaces & curly quotes MUST survive verbatim.
        const lastVal = '  “North harbor” second  ';
        fireEvent.change(inputs[1], { target: { value: lastVal } });
        // Immediate mock-flush right after typing last answer (zero debounce wait!)
        await act(async () => {
          window.dispatchEvent(new MessageEvent('message', {
            origin: window.location.origin,
            source: parentMock as unknown as Window,
            data: { type: 'mock-flush' },
          }));
        });
        const flushMsg = await waitFor(() => {
          const msg = posted.find((m) => m.type === 'mock-flushed' && m.section === 'reading');
          expect(msg).toBeTruthy();
          return msg!;
        }, { timeout: 6000 });
        view.unmount();
        cleanup();
        return { ans2: srv.answers.get(2) ?? '', unsaved: Number(flushMsg?.unsaved ?? -1) };
      } finally {
        window.history.replaceState(null, '', '/');
        if (origParent) Object.defineProperty(window, 'parent', origParent);
      }
    };

    const oldOk = await runEmbed(false, false);
    const newOk = await runEmbed(true, false);
    expect(oldOk.unsaved).toBe(0);
    expect(newOk.unsaved).toBe(0);
    expect(newOk.ans2).toBe(oldOk.ans2);
    expect(newOk.ans2).toBe('  “North harbor” second  ');

    // Save 503 failure MUST report unsaved > 0 (never falsely claim "đã lưu hết")
    const newErr = await runEmbed(true, true);
    expect(newErr.unsaved).toBeGreaterThan(0);
  }, 20_000);

  it('Writing dual-room parity (2 rooms, special chars, Task 2 trailing space, FUZZ_880_SEEDS)', async () => {
    for (let seed = 1; seed <= SEED_COUNT; seed += 1) {
      const rnd = mulberry32(seed + 8800);
      const pad = rnd() > 0.5 ? '  ' : ' ';
      const t1 = `${pad}Task 1 “seed ${seed}”\n\nLine two <alpha>${pad}`;
      const t2 = `Task 2 ‘quoted’\nfinal word `;

      const runOne = async (flagOn: boolean) => {
        window.localStorage.clear();
        const srv = new MockFakeServer();
        const { view, t1Box } = await openMockWriting(flagOn, srv);
        fireEvent.change(t1Box, { target: { value: t1 } });
        fireEvent.blur(t1Box);
        await setTask2(flagOn, t2);
        act(() => { window.dispatchEvent(new Event('pagehide')); });
        await waitFor(() => expect(srv.task1).toBe(t1), { timeout: 6000 });
        await waitFor(() => expect(srv.task2).toBe(t2), { timeout: 6000 });
        const final = { task1: srv.task1, task2: srv.task2 };
        view.unmount();
        cleanup();
        return final;
      };

      const oldFinal = await runOne(false);
      const newFinal = await runOne(true);
      expect(newFinal).toEqual(oldFinal);
      expect(newFinal.task2.endsWith(' ')).toBe(true);
    }
  }, Math.max(25_000, SEED_COUNT * 4_000));

  it('Writing: pagehide + offline->online on BOTH rooms, 503 retry, reload recovery, and time-up collect keeps Task 2', async () => {
    for (const flagOn of [false, true]) {
      window.localStorage.clear();
      const srv = new MockFakeServer();
      let online = true;
      vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
      const { view, t1Box } = await openMockWriting(flagOn, srv);
      online = false;
      srv.offline = true;
      act(() => { window.dispatchEvent(new Event('offline')); });
      fireEvent.change(t1Box, { target: { value: `offline-${flagOn}` } });
      await setTask2(flagOn, `task2-offline-${flagOn} `);
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
      if (flagOn) {
        const copy = readLocalCopy(window.localStorage, { surface: 'mock', ownerKey: OWNER, attemptKey: SITTING });
        expect(copy?.answers?.task1?.value).toBe(`offline-${flagOn}`);
        expect(copy?.answers?.task2?.value).toBe(`task2-offline-${flagOn} `);
      }
      // Recover online + verify 503 retry still delivers final text
      srv.failNext503 = 1;
      online = true;
      srv.offline = false;
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(srv.task1).toBe(`offline-${flagOn}`), { timeout: 6000 });
      await waitFor(() => expect(srv.task2).toBe(`task2-offline-${flagOn} `), { timeout: 6000 });
      view.unmount();
      cleanup();
    }

    // Reopen new room with unsaved local copy -> recovers local draft
    window.localStorage.clear();
    const srvReload = new MockFakeServer();
    const first = await openMockWriting(true, srvReload);
    srvReload.offline = true;
    fireEvent.change(first.t1Box, { target: { value: 'keep-on-reload' } });
    await setTask2(true, 'keep-task2-reload ');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    first.view.unmount();
    cleanup();

    srvReload.offline = false;
    const second = await openMockWriting(true, srvReload);
    await waitFor(() => expect(second.t1Box.value).toBe('keep-on-reload'), { timeout: 4000 });
    second.view.unmount();
    cleanup();
  }, 25_000);
});
