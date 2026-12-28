// Mục 880 (D-1118) — Thi thử (Mock) extra coverage per #10152:
// 1. Embedded Listening mock-flush (both rooms): type last answer -> immediate
//    mock-flush -> verify exact text + unsaved=0 when ok, and unsaved>0 on 503.
// 2. Time-up collect (both rooms): timer hits 0 with unsaved Task 1 & Task 2
//    -> submit body MUST keep BOTH Task 1 and Task 2 verbatim (never drops Task 2).
// 3. Out-of-order saves (both rooms): save 1 (A) delayed, save 2 (B) finishes first
//    -> client aborts stale save 1, ignores stale ACK, keeps B in UI and final submit.
// 4. Reload recovery with local copy (new room) & 503 retry recovery.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

const nav = vi.hoisted(() => ({ query: 'sitting=mock-880-x' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-mx', email: 'mx@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const SITTING = 'mock-880-x';
const OWNER = 'learner-880-mx';

const LT_TEST = {
  id: 'lt-mock-880',
  test_id: 'lt-mock-880',
  title: 'Embedded Listening 880',
  test_type: 'full',
  audio_url: 'https://audio.test/lt-mock-880.wav',
  total_questions: 2,
  sections: [
    {
      section_num: 1,
      title: 'Section 1',
      exercises: [
        {
          id: 'ex-1',
          exercise_type: 'short_answer',
          title: 'Booking Form',
          payload: {
            questions: [
              { q_num: 1, prompt: 'Guest name', question_type: 'short_answer' },
              { q_num: 2, prompt: 'Last answer', question_type: 'short_answer' },
            ],
          },
        },
      ],
    },
  ],
};

class EmbeddedListeningServer {
  answers = new Map<number, string>();
  fail503 = false;

  install(flagOn: boolean) {
    const srv = this;
    const handleGet = async (url: string) => {
      if (url.includes('/in-progress')) {
        return {
          attempt: {
            attempt_id: 'la-mock-880',
            started_at: new Date(Date.now() - 60_000).toISOString(),
            time_limit_minutes: 60,
            renderer_affinity: 'next',
            answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
          },
        };
      }
      if (url.includes('/review-flags')) return { attempt_id: 'la-mock-880', protocol: 'question-cas-v1', review_flags: [] };
      if (url.includes('/api/listening/tests/lt-mock-880')) return LT_TEST;
      return {};
    };
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['listening'] : [] },
      api: {
        get: vi.fn(handleGet),
        getWith: vi.fn(handleGet),
        post: vi.fn(async () => ({ attempt_id: 'la-mock-880', renderer_affinity: 'next' })),
        postWith: vi.fn(async () => ({ attempt_id: 'la-mock-880', renderer_affinity: 'next' })),
        patchWith: vi.fn(async (_url: string, body: { q_num: number; user_answer?: string }) => {
          if (srv.fail503) {
            const err = new Error('Service Unavailable') as Error & { status: number };
            err.status = 503;
            throw err;
          }
          srv.answers.set(Number(body.q_num), String(body.user_answer ?? ''));
          return { attempt_id: 'la-mock-880', q_num: body.q_num, user_answer: body.user_answer };
        }),
      },
    });
  }
}

class MockWritingServer {
  task1 = '';
  task2 = '';
  timeLeft = 1800;
  submitted = false;
  offline = false;
  failNext503 = 0;
  submitBodies: Array<{ task1_text?: string; task2_text?: string }> = [];
  saveSignals: Array<{ body: { task1_text?: string; task2_text?: string }; signal?: AbortSignal }> = [];
  delayFirstSave = false;
  private saveSeq = 0;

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
        reading_title: 'Mock 880 Extra',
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
    const handleWrite = async (
      url: string,
      body?: { task1_text?: string; task2_text?: string },
      _headers?: unknown,
      opts?: { signal?: AbortSignal },
    ) => {
      if (srv.offline) throw new TypeError('Failed to fetch');
      if (srv.failNext503 > 0 && String(url).includes('/writing')) {
        srv.failNext503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      if (String(url).includes('/sections/writing/submit')) {
        srv.submitBodies.push({ task1_text: body?.task1_text, task2_text: body?.task2_text });
        srv.task1 = String(body?.task1_text ?? '');
        srv.task2 = String(body?.task2_text ?? '');
        srv.submitted = true;
        return srv.payload();
      }
      if (String(url).includes('/writing') && body) {
        const seq = ++srv.saveSeq;
        srv.saveSignals.push({ body: { task1_text: body.task1_text, task2_text: body.task2_text }, signal: opts?.signal });
        if (srv.delayFirstSave && seq === 1) {
          await new Promise((r) => setTimeout(r, 140));
          // Simulate reversed delivery: only skip overwriting if the caller aborted.
          if (opts?.signal?.aborted) return srv.payload();
        }
        srv.task1 = String(body.task1_text ?? '');
        srv.task2 = String(body.task2_text ?? '');
        return srv.payload();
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

async function openMockWriting(flagOn: boolean, srv: MockWritingServer) {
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
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  return { view, t1Box };
}

async function setTask2(flagOn: boolean, value: string) {
  const tab = screen.getByRole('tab', { name: /Task 2/i });
  fireEvent.click(tab);
  const t2Box = await waitFor(() => {
    const el = flagOn
      ? screen.queryByLabelText('Answer for Task 2')
      : (document.querySelector('textarea') as HTMLTextAreaElement | null);
    expect(el).toBeTruthy();
    return el as HTMLTextAreaElement;
  });
  fireEvent.change(t2Box, { target: { value } });
  return t2Box;
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Element.prototype.scrollIntoView = vi.fn();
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
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  nav.query = `sitting=${SITTING}`;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) — Mock extra (#10152)', () => {
  it('Embedded Listening mock-flush: immediate flush keeps exact text and unsaved=0 in BOTH rooms, unsaved>0 on 503', async () => {
    const runEmbed = async (flagOn: boolean, fail503 = false) => {
      window.localStorage.clear();
      const srv = new EmbeddedListeningServer();
      srv.fail503 = fail503;
      srv.install(flagOn);
      const posted: Array<Record<string, unknown>> = [];
      const parentMock = { postMessage: vi.fn((msg: Record<string, unknown>) => posted.push(msg)) };
      const origParent = Object.getOwnPropertyDescriptor(window, 'parent');
      Object.defineProperty(window, 'parent', { configurable: true, value: parentMock });
      try {
        window.history.replaceState(null, '', '/listening/test/session?id=lt-mock-880&mock_embed=1');
        const view = render(<ListeningTestSession />);
        const inputs = await waitFor(() => {
          const els = screen.getAllByRole('textbox') as HTMLInputElement[];
          expect(els.length).toBeGreaterThanOrEqual(2);
          return els;
        });
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        const lastVal = '  “North harbor” second  ';
        fireEvent.change(inputs[1], { target: { value: lastVal } });
        await act(async () => {
          window.dispatchEvent(new MessageEvent('message', {
            origin: window.location.origin,
            source: parentMock as unknown as Window,
            data: { type: 'mock-flush' },
          }));
        });
        const flushMsg = await waitFor(() => {
          const msg = posted.find((m) => m.type === 'mock-flushed' && m.section === 'listening');
          expect(msg).toBeTruthy();
          return msg!;
        }, { timeout: 6000 });
        view.unmount();
        cleanup();
        return { ans2: srv.answers.get(2) ?? '', unsaved: Number(flushMsg.unsaved ?? -1) };
      } finally {
        document.body.inert = false;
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

    const newErr = await runEmbed(true, true);
    expect(newErr.unsaved).toBeGreaterThan(0);
  }, 20_000);

  it('Time-up collect keeps BOTH Task 1 and Task 2 verbatim in BOTH rooms', async () => {
    const t1Val = '  Task 1 time-up “ok”\n\nline 2  ';
    const t2Val = 'Task 2 time-up trailing ';

    for (const flagOn of [false, true]) {
      window.localStorage.clear();
      const srv = new MockWritingServer();
      srv.timeLeft = 2;
      const { view, t1Box } = await openMockWriting(flagOn, srv);
      fireEvent.change(t1Box, { target: { value: t1Val } });
      await setTask2(flagOn, t2Val);

      await waitFor(() => expect(srv.submitBodies.length).toBeGreaterThanOrEqual(1), { timeout: 6000 });
      expect(srv.submitBodies[0].task1_text).toBe(t1Val);
      expect(srv.submitBodies[0].task2_text).toBe(t2Val);
      expect(srv.task1).toBe(t1Val);
      expect(srv.task2).toBe(t2Val);
      view.unmount();
      cleanup();
    }
  }, 20_000);

  it('Out-of-order saves (save 1 delayed, save 2 resolves first) keep latest text in BOTH rooms', async () => {
    for (const flagOn of [false, true]) {
      window.localStorage.clear();
      const srv = new MockWritingServer();
      srv.delayFirstSave = true;
      const { view, t1Box } = await openMockWriting(flagOn, srv);

      // Save 1 (delayed)
      fireEvent.change(t1Box, { target: { value: 'stale-version-A' } });
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      await waitFor(() => expect(srv.saveSignals.length).toBe(1), { timeout: 3000 });

      // Save 2 (immediate, aborts save 1 via keepalive)
      fireEvent.change(t1Box, { target: { value: 'latest-version-B ' } });
      await setTask2(flagOn, 'task2-latest-B ');
      act(() => { window.dispatchEvent(new Event('pagehide')); });

      await waitFor(() => expect(srv.saveSignals.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
      expect(srv.saveSignals[0].signal?.aborted).toBe(true);
      await waitFor(() => expect(srv.task1).toBe('latest-version-B '), { timeout: 4000 });
      await waitFor(() => expect(srv.task2).toBe('task2-latest-B '), { timeout: 4000 });

      // Wait for delayed save 1 promise to finish and confirm it did not overwrite latest B.
      await act(async () => { await new Promise((r) => setTimeout(r, 190)); });
      expect(srv.task1).toBe('latest-version-B ');
      expect(srv.task2).toBe('task2-latest-B ');

      view.unmount();
      cleanup();
    }
  }, 20_000);

  it('503 save retry and reload local-copy recovery work in the new room', async () => {
    window.localStorage.clear();
    const srv = new MockWritingServer();
    let online = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);

    const first = await openMockWriting(true, srv);
    online = false;
    srv.offline = true;
    act(() => { window.dispatchEvent(new Event('offline')); });
    fireEvent.change(first.t1Box, { target: { value: 'recover-t1' } });
    await setTask2(true, 'recover-t2 ');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    const copy = readLocalCopy(window.localStorage, { surface: 'mock', ownerKey: OWNER, attemptKey: SITTING });
    expect(copy?.answers?.task1?.value).toBe('recover-t1');
    expect(copy?.answers?.task2?.value).toBe('recover-t2 ');
    first.view.unmount();
    cleanup();

    // Reopen with local copy while server still has blanks; first write returns 503 then auto-retries (RETRY_MS=5s).
    online = true;
    srv.offline = false;
    srv.failNext503 = 1;
    const second = await openMockWriting(true, srv);
    await waitFor(() => expect(second.t1Box.value).toBe('recover-t1'), { timeout: 4000 });
    await waitFor(() => expect(srv.task1).toBe('recover-t1'), { timeout: 7500 });
    await waitFor(() => expect(srv.task2).toBe('recover-t2 '), { timeout: 2000 });
    second.view.unmount();
    cleanup();
  }, 20_000);
});
