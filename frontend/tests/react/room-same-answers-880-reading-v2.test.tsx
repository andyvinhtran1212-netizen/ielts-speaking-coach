// Mục 880 (D-1118) — Reading (`ReadingExamSession` flag OFF vs flag ON 'reading').
// Real dual-room parity + pagehide + offline->online + prompt/passage parity + clear "" (< 20s CI).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-rd', email: 'rd@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const TEST_PAYLOAD = {
  test_id: 'rd-test-880',
  title: 'Reading Parity 880',
  time_limit_minutes: 60,
  total_questions: 2,
  passages: [
    { passage_order: 1, title: 'Passage 1', body_markdown: 'The northern harbor opened in 1892.' },
  ],
  questions: [
    { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Which harbor opened?' },
    { q_num: 2, passage_order: 1, question_type: 'short_answer', prompt: 'In which year?' },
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
  offline = false;

  snapshot() {
    return {
      finalAnswers: Object.fromEntries([...this.answers.entries()].sort(([a], [b]) => a - b)),
      uniqueWritePaths: [...new Set(this.writePaths)].sort(),
      submitCalls: this.submitCalls,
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
            return {
              test: TEST_PAYLOAD,
              in_progress: {
                attempt_id: 'rd-att-880',
                started_at: new Date(Date.now() - 60_000).toISOString(),
                time_limit_minutes: 60,
                answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
                renderer_affinity: 'next',
              },
            };
          }
          return {};
        }),
        postWith: vi.fn(async (url: string) => {
          srv.writePaths.push(`POST ${url}`);
          if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
          if (url.endsWith('/submit')) { srv.submitCalls += 1; return { attempt_id: 'rd-att-880', status: 'submitted' }; }
          return { attempt_id: 'rd-att-880' };
        }),
        patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer?: string; answer?: string }) => {
          srv.writePaths.push(`PATCH ${url}`);
          if (srv.offline) throw new TypeError('Failed to fetch');
          const val = String(body.user_answer ?? body.answer ?? '');
          srv.answers.set(Number(body.q_num), val);
          return { attempt_id: 'rd-att-880', q_num: body.q_num };
        }),
      },
    });
  }
}

async function openReading(flagOn: boolean, srv: ReadingFakeServer) {
  srv.install(flagOn);
  const view = render(<ReadingExamSession />);
  const cont = await screen.findByRole('button', { name: /Continue|Resume/i });
  fireEvent.click(cont);
  const inputs = await waitFor(() => {
    const list = screen.getAllByRole('textbox') as HTMLInputElement[];
    expect(list.length).toBeGreaterThanOrEqual(2);
    return list;
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  return { view, inputs };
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
  it('Seeded dual-room episodes (2 seeds) match prompt, passage, finalAnswers & writePaths incl. clear ""', async () => {
    const runSeed = async (flagOn: boolean, seed: number) => {
      const rng = mulberry32(seed);
      const srv = new ReadingFakeServer();
      const { view, inputs } = await openReading(flagOn, srv);
      const bodyText = document.body.textContent || '';
      const hasPassage = bodyText.includes('northern harbor opened in 1892');
      const hasPrompts = bodyText.includes('Which harbor opened?') && bodyText.includes('In which year?');

      const v1 = `northern harbor ${seed % 100}`;
      const v2 = rng() > 0.35 ? '1892' : '';
      fireEvent.change(inputs[0], { target: { value: v1 } });
      fireEvent.blur(inputs[0]);
      fireEvent.change(inputs[1], { target: { value: '1800' } });
      fireEvent.change(inputs[1], { target: { value: v2 } });
      fireEvent.blur(inputs[1]);

      await waitFor(() => expect(srv.answers.get(1)).toBe(v1), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(2)).toBe(v2), { timeout: 2500 });
      const snap = srv.snapshot();
      view.unmount();
      cleanup();
      return { snap, hasPassage, hasPrompts };
    };

    for (const seed of [882001, 882002]) {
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

  it('pagehide saves local copy and offline->online auto-resends without extra click', async () => {
    const srv = new ReadingFakeServer();
    let online = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
    const { view, inputs } = await openReading(true, srv);

    online = false;
    srv.offline = true;
    act(() => { window.dispatchEvent(new Event('offline')); });
    fireEvent.change(inputs[0], { target: { value: 'saved on pagehide' } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    const copy = readLocalCopy(window.localStorage, { surface: 'reading', ownerKey: 'learner-880-rd', attemptKey: 'rd-att-880' });
    expect(copy?.answers?.['1']?.value).toBe('saved on pagehide');
    // Wait until the offline PATCH attempt has actually failed and settled into the retry queue
    await waitFor(() => expect(srv.writePaths.some((p) => p.startsWith('PATCH '))).toBe(true), { timeout: 1000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    expect(srv.answers.get(1)).toBeUndefined();

    online = true;
    srv.offline = false;
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(srv.answers.get(1)).toBe('saved on pagehide'), { timeout: 200 });
    view.unmount();
  });
});
