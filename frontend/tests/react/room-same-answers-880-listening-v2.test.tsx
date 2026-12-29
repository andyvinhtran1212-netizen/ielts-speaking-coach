// Mục 880 (D-1118) — Listening test (`ListeningTestSession` flag OFF vs flag ON 'listening').
// Upgraded per thư 2255 §2:
//   - all question types (short_answer, mcq_3option, mcq_multi w/ choose=2 cap + deselect, matching matrix)
//   - audio src parity + clear ""
//   - immediate submit after typing last answer (leading/trailing spaces, curly quotes, Vietnamese diacritics)
//   - reload with unsaved local copy (fresh server in phase 2!) + pagehide & offline->online in BOTH old and new rooms
//   - 503 retry + out-of-order PATCH replies
//   - write-lease loss (409 lease_lost) does NOT report "Saved"
//   - LT_880_SEEDS=200 manual mode (CI default 2, < 20s)
// Zero product edits, zero hand-simulated rooms.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-lt', email: 'lt@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const SUBMIT_PATH = '/api/listening/tests/attempts/lt-att-880/submit';
const TRICKY_TEXT = '  “Hà Nội” — café  ';
const LT_SEED_COUNT = Math.max(1, Number(process.env.LT_880_SEEDS || 2));

const LT_TEST = {
  id: 'lt-test-880',
  test_id: 'lt-test-880',
  title: 'Listening Parity 880',
  test_type: 'full',
  audio_url: 'https://audio.test/lt-880.wav',
  total_questions: 5,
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
            ],
          },
        },
        {
          id: 'ex-2',
          exercise_type: 'mcq_3option',
          title: 'Arrival',
          payload: {
            questions: [
              {
                q_num: 2,
                prompt: 'Arrival day?',
                options: [
                  { letter: 'A', text: 'Monday' },
                  { letter: 'B', text: 'Tuesday' },
                  { letter: 'C', text: 'Wednesday' },
                ],
              },
            ],
          },
        },
        {
          id: 'ex-3',
          exercise_type: 'mcq_multi',
          title: 'Facilities',
          payload: {
            metadata: {
              choose: 2,
              match_options: [
                { letter: 'A', text: 'Pool' },
                { letter: 'B', text: 'Gym' },
                { letter: 'C', text: 'Cafe' },
              ],
            },
            questions: [
              { q_num: 3, prompt: 'Pick two facilities (1)' },
              { q_num: 4, prompt: 'Pick two facilities (2)' },
            ],
          },
        },
        {
          id: 'ex-4',
          exercise_type: 'matching',
          title: 'Rooms',
          payload: {
            metadata: {
              match_options: [
                { letter: 'A', text: 'Hall' },
                { letter: 'B', text: 'Deck' },
              ],
            },
            questions: [
              { q_num: 5, prompt: 'Breakfast venue' },
            ],
          },
        },
      ],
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

class ListeningFakeServer {
  answers = new Map<number, string>();
  writePaths: string[] = [];
  submitCalls = 0;
  submitPaths: string[] = [];
  submitBodies: unknown[] = [];
  requestLog: Array<{ method: string; url: string; body?: unknown }> = [];
  offline = false;
  failStatus: number | null = null;
  private failNextPatch = false;
  private patchHook: ((body: { q_num: number; user_answer?: string }, apply: () => void) => Promise<void>) | null = null;
  private guardedLease = false;
  private loseLeaseOnPatch = false;
  leaseFailStatus: number | null = null;

  failOnce() { this.failNextPatch = true; }
  enableGuardedLease() { this.guardedLease = true; }
  triggerLeaseLostOnPatch() { this.loseLeaseOnPatch = true; }
  setPatchHook(hook: ((body: { q_num: number; user_answer?: string }, apply: () => void) => Promise<void>) | null) {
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
    const handleGet = async (url: string) => {
      if (url.includes('/in-progress')) {
        return {
          attempt: {
            attempt_id: 'lt-att-880',
            started_at: new Date(Date.now() - 60_000).toISOString(),
            time_limit_minutes: 60,
            renderer_affinity: 'next',
            write_guarded: srv.guardedLease,
            answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
          },
        };
      }
      if (url.includes('/review-flags')) return { attempt_id: 'lt-att-880', protocol: 'question-cas-v1', review_flags: [] };
      if (url.includes('/attempts/lt-att-880')) {
        return {
          attempt_id: 'lt-att-880',
          status: 'in_progress',
          write_guarded: srv.guardedLease,
          answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
        };
      }
      if (url.includes('/api/listening/tests/lt-test-880')) return LT_TEST;
      return {};
    };
    const handlePost = async (url: string, body?: unknown) => {
      if (url.startsWith('/api/analytics/')) return { ok: true };
      srv.writePaths.push(`POST ${url}`);
      srv.requestLog.push({ method: 'POST', url, body });
      if (url.endsWith('/write-lease')) {
        if (srv.leaseFailStatus !== null) {
          const err = new Error(`HTTP ${srv.leaseFailStatus}`) as Error & { status?: number };
          err.status = srv.leaseFailStatus;
          throw err;
        }
        if (srv.guardedLease) return { lease_token: 'lt-lease-880', expires_in_seconds: 60 };
        const err = new Error('Not Found') as Error & { status?: number };
        err.status = 404;
        throw err;
      }
      if (url.endsWith('/write-lease/renew')) {
        return { lease_token: 'lt-lease-880', expires_in_seconds: 60 };
      }
      if (url.endsWith('/submit')) {
        srv.submitCalls += 1;
        srv.submitPaths.push(url);
        srv.submitBodies.push(body ?? {});
        return { attempt_id: 'lt-att-880', status: 'submitted' };
      }
      return { attempt_id: 'lt-att-880', renderer_affinity: 'next' };
    };
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['listening'] : [] },
      api: {
        get: vi.fn(handleGet),
        getWith: vi.fn(handleGet),
        post: vi.fn(handlePost),
        postWith: vi.fn(handlePost),
        patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer?: string }) => {
          srv.writePaths.push(`PATCH ${url}`);
          srv.requestLog.push({ method: 'PATCH', url, body });
          if (srv.offline) throw new TypeError('Failed to fetch');
          if (srv.loseLeaseOnPatch) {
            const err = new Error('Lease lost') as Error & { status?: number; detail?: { reason: string } };
            err.status = 409;
            err.detail = { reason: 'lease_lost' };
            throw err;
          }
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
            srv.answers.set(Number(body.q_num), String(body.user_answer ?? ''));
          };
          if (srv.patchHook) await srv.patchHook(body, apply);
          else apply();
          return { attempt_id: 'lt-att-880', q_num: body.q_num, user_answer: body.user_answer };
        }),
      },
    });
  }
}

async function openListening(flagOn: boolean, srv: ListeningFakeServer, clearStorage = true) {
  if (clearStorage) {
    window.localStorage.clear();
    window.sessionStorage.clear();
  }
  srv.install(flagOn);
  const view = render(<ListeningTestSession />);
  let resumed = false;
  const q1 = await waitFor(() => {
    if (!resumed) {
      const resumeBtn = screen.queryByRole('button', { name: 'Resume test' });
      if (resumeBtn) { resumed = true; fireEvent.click(resumeBtn); }
    }
    const el = document.querySelector('input[data-q-num="1"]') as HTMLInputElement | null;
    if (!el) throw new Error('q1 input not ready');
    return el;
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  return { view, q1 };
}

async function clickListeningSubmit(flagOn: boolean) {
  const trigger = await waitFor(() => {
    const btn = screen.getByRole('button', { name: 'Submit answers' });
    if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') {
      throw new Error('submit trigger disabled');
    }
    return btn;
  });
  fireEvent.click(trigger);
  if (flagOn) {
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  } else {
    const dialog = await screen.findByRole('dialog', { name: 'Submit answers?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  }
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  window.history.replaceState(null, '', '/listening/test/session?id=lt-test-880&mock_embed=1');
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) — Listening test (ListeningTestSession real dual-room)', () => {
  it(`Seeded dual-room (${LT_SEED_COUNT} seeds, all question types + mcq_multi cap/deselect + clear "") match verbatim`, async () => {
    const runSeed = async (flagOn: boolean, seed: number) => {
      const rng = mulberry32(seed);
      const srv = new ListeningFakeServer();
      const { view, q1 } = await openListening(flagOn, srv);
      const audioSrc = document.querySelector('audio')?.getAttribute('src') || '';

      // 1. short_answer with spaces/curly quotes/diacritics (or cleared "")
      const v1 = rng() > 0.25 ? `  “Minh ${seed % 100}” — café  ` : '';
      fireEvent.change(q1, { target: { value: 'temp' } });
      fireEvent.change(q1, { target: { value: v1 } });
      fireEvent.blur(q1);

      // 2. mcq_3option
      const mcqGroup = screen.getByRole('radiogroup', { name: 'Question 2' });
      fireEvent.click(within(mcqGroup).getByRole('radio', { name: /Tuesday/ }));

      // 3. mcq_multi (choose=2 cap + deselect + unlock!)
      const multiGroup = screen.getByRole('group', { name: 'Answers 3 to 4' });
      const cbA = within(multiGroup).getByRole('checkbox', { name: /Pool/ }) as HTMLInputElement;
      const cbB = within(multiGroup).getByRole('checkbox', { name: /Gym/ }) as HTMLInputElement;
      const cbC = within(multiGroup).getByRole('checkbox', { name: /Cafe/ }) as HTMLInputElement;
      fireEvent.click(cbA);
      fireEvent.click(cbB);
      expect(cbC.disabled).toBe(true); // over-selection blocked!
      fireEvent.click(cbA); // deselect A -> C unlocks
      expect(cbC.disabled).toBe(false);
      fireEvent.click(cbC);

      // 4. matching matrix
      const matchRadio = screen.getByLabelText('Question 5: B');
      fireEvent.click(matchRadio);

      await waitFor(() => expect(srv.answers.get(1)).toBe(v1), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(2)).toBe('B'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(3)).toBe('B'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(4)).toBe('C'), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(5)).toBe('B'), { timeout: 2500 });
      const snap = srv.snapshot();
      view.unmount();
      cleanup();
      return { snap, audioSrc };
    };

    for (let i = 0; i < LT_SEED_COUNT; i += 1) {
      const seed = 883001 + i;
      const oldRun = await runSeed(false, seed);
      const newRun = await runSeed(true, seed);
      expect(newRun.audioSrc).toBe(oldRun.audioSrc);
      expect(newRun.audioSrc).toBe('https://audio.test/lt-880.wav');
      expect(newRun.snap.finalAnswers).toEqual(oldRun.snap.finalAnswers);
      // Intentional EXAMLISTENT-0070 difference: the new room attempts write-lease acquisition.
      const leasePaths = newRun.snap.uniqueWritePaths.filter((p) => p.endsWith('/write-lease'));
      expect(leasePaths).toHaveLength(1);
      expect(newRun.snap.uniqueWritePaths.filter((p) => !p.endsWith('/write-lease'))).toEqual(oldRun.snap.uniqueWritePaths);
    }
  });

  it('Immediate submit after typing last answer flushes spaces & curly quotes BEFORE exact submit path in BOTH rooms', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=lt-test-880');
    const runSubmit = async (flagOn: boolean) => {
      const srv = new ListeningFakeServer();
      const { view, q1 } = await openListening(flagOn, srv);
      fireEvent.change(q1, { target: { value: TRICKY_TEXT } });
      await clickListeningSubmit(flagOn);
      await waitFor(() => expect(srv.submitCalls).toBe(1), { timeout: 2500 });

      const lastQ1PatchIdx = srv.requestLog.reduce(
        (acc, entry, idx) => (
          entry.method === 'PATCH'
          && (entry.body as { q_num?: number; user_answer?: string })?.q_num === 1
          && (entry.body as { user_answer?: string })?.user_answer === TRICKY_TEXT
            ? idx
            : acc
        ),
        -1,
      );
      const submitIdx = srv.requestLog.findIndex((entry) => entry.method === 'POST' && entry.url.endsWith('/submit'));
      const snap = srv.snapshot();
      view.unmount();
      cleanup();
      return { snap, lastQ1PatchIdx, submitIdx };
    };

    const oldRun = await runSubmit(false);
    const newRun = await runSubmit(true);
    expect(oldRun.snap.submitPaths).toEqual([SUBMIT_PATH]);
    expect(newRun.snap.submitPaths).toEqual([SUBMIT_PATH]);
    expect(oldRun.lastQ1PatchIdx).toBeGreaterThanOrEqual(0);
    expect(oldRun.lastQ1PatchIdx).toBeLessThan(oldRun.submitIdx);
    expect(newRun.lastQ1PatchIdx).toBeGreaterThanOrEqual(0);
    expect(newRun.lastQ1PatchIdx).toBeLessThan(newRun.submitIdx);
    expect(oldRun.snap.finalAnswers[1]).toBe(TRICKY_TEXT);
    expect(newRun.snap.finalAnswers[1]).toBe(TRICKY_TEXT);
    expect(newRun.snap.submitBodies).toEqual(oldRun.snap.submitBodies);
  });

  it('pagehide keeps local copy, reload restores unsaved verbatim answer (new room only, fresh phase-2 server), and offline->online auto-resends in BOTH rooms', async () => {
    const runOfflineOnline = async (flagOn: boolean) => {
      const srv = new ListeningFakeServer();
      let online = true;
      vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
      const { view, q1 } = await openListening(flagOn, srv);

      online = false;
      srv.offline = true;
      act(() => { window.dispatchEvent(new Event('offline')); });
      fireEvent.change(q1, { target: { value: TRICKY_TEXT } });
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      if (flagOn) {
        const copy = readLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-880-lt', attemptKey: 'lt-att-880' });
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

    // Reload with unsaved local copy on exam-room using a FRESH fake server for phase 2
    const srvReload1 = new ListeningFakeServer();
    let online = false;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
    const first = await openListening(true, srvReload1, true);
    srvReload1.offline = true;
    act(() => { window.dispatchEvent(new Event('offline')); });
    fireEvent.change(first.q1, { target: { value: TRICKY_TEXT } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(srvReload1.answers.get(1)).toBeUndefined();
    first.view.unmount();
    cleanup();
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });

    const srvReload2 = new ListeningFakeServer();
    online = true;
    srvReload2.offline = false;
    const second = await openListening(true, srvReload2, false);
    await waitFor(() => expect(srvReload2.answers.get(1)).toBe(TRICKY_TEXT), { timeout: 2500 });
    expect(second.q1.value).toBe(TRICKY_TEXT);
    second.view.unmount();
  });

  it('503 retry and out-of-order PATCH replies keep latest verbatim answer in BOTH rooms', async () => {
    const runFaults = async (flagOn: boolean) => {
      const srv = new ListeningFakeServer();
      let releaseFirst!: () => void;
      let firstStarted = false;
      const gate = new Promise<void>((r) => { releaseFirst = r; });

      const { view, q1 } = await openListening(flagOn, srv);
      srv.failOnce();
      fireEvent.change(q1, { target: { value: 'after 503' } });
      fireEvent.blur(q1);
      await waitFor(() => expect(srv.writePaths.filter((p) => p.startsWith('PATCH ')).length).toBeGreaterThanOrEqual(1), { timeout: 1000 });
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(srv.answers.get(1)).toBeUndefined();
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(srv.answers.get(1)).toBe('after 503'), { timeout: 2500 });

      srv.setPatchHook(async (body, apply) => {
        if (body.q_num === 1 && body.user_answer === 'stale older' && !firstStarted) {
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

  it('Write-lease loss (409 lease_lost) does NOT report Saved and blocks fake success in exam-room', async () => {
    const srv = new ListeningFakeServer();
    srv.enableGuardedLease();
    const { view, q1 } = await openListening(true, srv);

    srv.triggerLeaseLostOnPatch();
    fireEvent.change(q1, { target: { value: 'unsaved after lease loss' } });
    fireEvent.blur(q1);

    await waitFor(() => expect(srv.writePaths.some((p) => p.startsWith('PATCH '))).toBe(true), { timeout: 1500 });
    await waitFor(() => expect(document.querySelector('[data-lease-lost]')).toBeTruthy(), { timeout: 1500 });
    expect(srv.answers.get(1)).toBeUndefined();
    const text = document.body.textContent || '';
    expect(text).toMatch(/another tab or window/i);
    expect(text).not.toMatch(/All answers saved|Saved at /i);
    view.unmount();
  });

  it('Write-lease 503 does NOT report Saved, writes nothing unguarded, and reports unsaved > 0 on mock-flush', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=lt-test-880&mock_embed=1');
    const srv = new ListeningFakeServer();
    srv.enableGuardedLease();
    srv.leaseFailStatus = 503;
    const postSpy = vi.fn();
    Object.defineProperty(window, 'parent', { configurable: true, value: { postMessage: postSpy } });
    const { view, q1 } = await openListening(true, srv);
    fireEvent.change(q1, { target: { value: 'lease-503-text' } });
    fireEvent.blur(q1);
    await waitFor(() => {
      expect(document.body.textContent || '').toContain('Unable to confirm your saved answers yet');
    }, { timeout: 2500 });
    expect(srv.answers.get(1)).toBeUndefined();
    expect(document.body.textContent || '').not.toMatch(/All answers saved|Saved at /i);
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: window.parent as unknown as MessageEventSource,
        data: { type: 'mock-flush' },
      }));
    });
    await waitFor(() => {
      const found = postSpy.mock.calls.map((c) => c[0] as { type?: string }).find((m) => m?.type === 'mock-flushed');
      if (!found) throw new Error('mock-flushed not received');
    }, { timeout: 2500 });
    const msg = postSpy.mock.calls.map((c) => c[0] as { type?: string; unsaved?: number }).find((m) => m?.type === 'mock-flushed')!;
    expect(msg.unsaved).toBeGreaterThan(0);
    expect(srv.answers.get(1)).toBeUndefined();
    expect(srv.writePaths.some((p) => p.startsWith('PATCH '))).toBe(false);
    expect(document.body.textContent || '').not.toMatch(/All answers saved|Saved at /i);
    view.unmount();
    cleanup();
  });
});
