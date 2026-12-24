// Mục 880 (D-1118) — Listening test (`ListeningTestSession` flag OFF vs flag ON 'listening').
// Real dual-room seeded parity (< 20s CI), zero product edits, zero hand-simulated rooms.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-lt', email: 'lt@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const LT_TEST = {
  id: 'lt-test-880',
  test_id: 'lt-test-880',
  title: 'Listening Parity 880',
  test_type: 'full',
  audio_url: 'https://audio.test/lt-880.wav',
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
              { q_num: 2, prompt: 'Arrival day', question_type: 'short_answer' },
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

  snapshot() {
    return {
      finalAnswers: Object.fromEntries([...this.answers.entries()].sort(([a], [b]) => a - b)),
      uniqueWritePaths: [...new Set(this.writePaths)].sort(),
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
            answers: [...srv.answers.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer })),
          },
        };
      }
      if (url.includes('/review-flags')) return { attempt_id: 'lt-att-880', protocol: 'question-cas-v1', review_flags: [] };
      if (url.includes('/api/listening/tests/lt-test-880')) return LT_TEST;
      return {};
    };
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['listening'] : [] },
      api: {
        get: vi.fn(handleGet),
        getWith: vi.fn(handleGet),
        post: vi.fn(async (url: string) => {
          srv.writePaths.push(`POST ${url}`);
          return { attempt_id: 'lt-att-880', renderer_affinity: 'next' };
        }),
        postWith: vi.fn(async (url: string) => {
          srv.writePaths.push(`POST ${url}`);
          return { attempt_id: 'lt-att-880', renderer_affinity: 'next' };
        }),
        patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer?: string }) => {
          srv.writePaths.push(`PATCH ${url}`);
          srv.answers.set(Number(body.q_num), String(body.user_answer ?? ''));
          return { attempt_id: 'lt-att-880', q_num: body.q_num, user_answer: body.user_answer };
        }),
      },
    });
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

describe('Mục 880 (D-1118) — Listening test (ListeningTestSession real dual-room seeded parity)', () => {
  it('Seeded dual-room episodes (3 seeds) match finalAnswers & writePaths incl. clear ""', async () => {
    const runSeed = async (flagOn: boolean, seed: number) => {
      const rng = mulberry32(seed);
      const srv = new ListeningFakeServer();
      srv.install(flagOn);
      const { unmount } = render(<ListeningTestSession />);
      const inputs = await waitFor(() => {
        const list = screen.getAllByRole('textbox') as HTMLInputElement[];
        expect(list.length).toBeGreaterThanOrEqual(2);
        return list;
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      const v1 = `Minh ${seed % 100}`;
      const v2 = rng() > 0.35 ? 'Tuesday' : '';
      fireEvent.change(inputs[0], { target: { value: v1 } });
      fireEvent.blur(inputs[0]);
      fireEvent.change(inputs[1], { target: { value: 'Monday' } });
      fireEvent.change(inputs[1], { target: { value: v2 } });
      fireEvent.blur(inputs[1]);

      await waitFor(() => expect(srv.answers.get(1)).toBe(v1), { timeout: 2500 });
      await waitFor(() => expect(srv.answers.get(2)).toBe(v2), { timeout: 2500 });
      const snap = srv.snapshot();
      unmount();
      cleanup();
      return snap;
    };

    for (const seed of [883001, 883002, 883003]) {
      const oldSnap = await runSeed(false, seed);
      const newSnap = await runSeed(true, seed);
      expect(newSnap.finalAnswers).toEqual(oldSnap.finalAnswers);
      // Intentional EXAMLISTENT-0070 difference: the new room acquires a single-writer lease.
      const leasePaths = newSnap.uniqueWritePaths.filter((p) => p.endsWith('/write-lease'));
      expect(leasePaths).toHaveLength(1);
      expect(newSnap.uniqueWritePaths.filter((p) => !p.endsWith('/write-lease'))).toEqual(oldSnap.uniqueWritePaths);
    }
  });
});
