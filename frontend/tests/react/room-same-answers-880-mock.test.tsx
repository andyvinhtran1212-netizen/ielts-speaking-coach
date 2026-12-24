// Mục 880 (D-1118) — Đợt 6: Phòng Thi thử (Mock Exam `EXAMMOCK-0071`).
// Purely test-only: mounts embedded ReadingExamSession (mock_embed=1) and
// ListeningTestSession (mock_embed=1) with flag OFF vs flag ON, sends real
// `mock-flush` immediately (0ms) after the last keystroke before the 500ms debounce,
// verifies `mock-flushed` { unsaved: 0 } and that the final keystroke reached the server.
// Also verifies mockSubmitOutcome (`0071 FR-007`), self-tests, and 20-seed CI slice.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { mockSubmitOutcome } from '@/lib/mock-exam-model.mjs';
import {
  buildSyntheticListeningTest,
  buildSyntheticReadingTest,
  ListeningFakeServer,
  LT_ATTEMPT_ID,
  LT_TEST_ID,
  MOCK_SITTING_ID,
  READING_ATTEMPT_ID,
  READING_TEST_ID,
  ReadingFakeServer,
  runMockSeededFuzz,
  runMockSelfTests880,
} from '../helpers/room-same-answers-880.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-mock', email: 'learner-880@example.invalid' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

async function sendMockFlushAndWait(section: 'reading' | 'listening') {
  return new Promise<{ type: string; section: string; unsaved: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`mock-flushed timeout for ${section}`)), 3000);
    const onMsg = (event: MessageEvent) => {
      if (event.data?.type !== 'mock-flushed' || event.data?.section !== section) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMsg);
      resolve(event.data);
    };
    window.addEventListener('message', onMsg);
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: window,
      data: { type: 'mock-flush' },
    }));
  });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.body.inert = false;
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>` });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.inert = false;
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  delete (window as unknown as Record<string, unknown>).MockHook;
});

describe('Mục 880 Đợt 6 — Phòng Thi thử (mock-flush & EXAMMOCK-0071)', () => {
  it('Reading mock_embed=1 captures pre-debounce last keystroke on mock-flush in both flag OFF and ON', async () => {
    const run = async (flag: boolean) => {
      const server = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
      const testData = buildSyntheticReadingTest();
      Object.assign(window, {
        __AVER_RUNTIME_CONFIG__: { environment: 'staging', examRoomSurfaces: flag ? ['reading', 'mock'] : [] },
        MockHook: { attach: vi.fn(async () => {}), isSealedResponse: () => true, showSealedAndReturn: vi.fn() },
        api: {
          get: vi.fn(),
          getWith: vi.fn(async (url: string) => (url.includes('/boot') ? {
            test: testData,
            in_progress: {
              attempt_id: READING_ATTEMPT_ID,
              started_at: new Date(Date.now() - 60_000).toISOString(),
              time_limit_minutes: 60,
              answers: [{ q_num: 1, user_answer: 'TRUE' }],
              renderer_affinity: 'next',
              attempt_purpose: 'mock_delivery',
              mock_sitting_id: MOCK_SITTING_ID,
            },
          } : {})),
          postWith: vi.fn(async (url: string) => (url.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : { ok: true })),
          patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer: string }) => server.patchAnswer(url, body)),
        },
      });
      window.history.replaceState(null, '', `/reading/exam/session?test_id=${READING_TEST_ID}&sitting_id=${MOCK_SITTING_ID}&mock_embed=1`);
      const view = render(<ReadingExamSession />);
      await screen.findByLabelText('Reading passage');
      await waitFor(() => expect(screen.getByLabelText('Answer 1').closest('fieldset')?.disabled ?? false).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: flag ? /^Passage 3\b/ : /^Part 3\b/ }));
      const field = await screen.findByLabelText('Answer 16');
      // Last keystroke 0ms before mock-flush (well before 500ms debounce!)
      fireEvent.change(field, { target: { value: ' final reading’s note ' } });
      const ack = await sendMockFlushAndWait('reading');
      expect(ack).toEqual({ type: 'mock-flushed', section: 'reading', unsaved: 0 });
      view.unmount();
      cleanup();
      document.body.inert = false;
      return server.canonical.get(16);
    };

    const offFinal = await run(false);
    const onFinal = await run(true);
    expect(offFinal).toBe(' final reading’s note ');
    expect(onFinal).toBe(' final reading’s note ');
  });

  it('Listening mock_embed=1 captures pre-debounce last keystroke on mock-flush in both flag OFF and ON', async () => {
    const run = async (flag: boolean) => {
      const server = new ListeningFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
      const testData = buildSyntheticListeningTest();
      const attemptObj = {
        attempt_id: LT_ATTEMPT_ID,
        started_at: new Date().toISOString(),
        time_limit_minutes: 60,
        answers: [{ q_num: 1, user_answer: 'An' }],
        renderer_affinity: 'next',
        attempt_purpose: 'mock_delivery',
        mock_sitting_id: MOCK_SITTING_ID,
      };
      Object.assign(window, {
        __AVER_RUNTIME_CONFIG__: { environment: 'staging', examRoomSurfaces: flag ? ['listening', 'mock'] : [] },
        MockHook: { attach: vi.fn(async () => {}), isSealedResponse: () => true, showSealedAndReturn: vi.fn() },
        api: {
          getWith: vi.fn(async (path: string) => {
            if (path.endsWith('/review-flags')) return { attempt_id: LT_ATTEMPT_ID, protocol: 'question-cas-v1', review_flags: [] };
            if (path.includes('/in-progress')) return { attempt: attemptObj };
            return { attempt_id: LT_ATTEMPT_ID, status: 'in_progress' };
          }),
          get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt: attemptObj } : testData)),
          post: vi.fn(async () => ({ renderer_affinity: 'next' })),
          postWith: vi.fn(async (path: string) => {
            if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
            if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
            return { ok: true };
          }),
          patchWith: vi.fn(async (path: string, body: { q_num: number; user_answer: string }) => server.patchAnswer(path, body)),
          putWith: vi.fn(async () => ({ ok: true })),
        },
      });
      window.history.replaceState(null, '', `/listening/test/session?id=${LT_TEST_ID}&sitting_id=${MOCK_SITTING_ID}&mock_embed=1`);
      const view = render(<ListeningTestSession />);
      await screen.findByLabelText('Answer 1');
      await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
      fireEvent.click(screen.getByRole('button', { name: /^Part 4\b/ }));
      const field = await screen.findByLabelText('Answer 14');
      // Last keystroke 0ms before mock-flush (well before 500ms debounce!)
      fireEvent.change(field, { target: { value: ' final listening’s word ' } });
      const ack = await sendMockFlushAndWait('listening');
      expect(ack).toMatchObject({ type: 'mock-flushed', section: 'listening', unsaved: 0 });
      view.unmount();
      cleanup();
      document.body.inert = false;
      return server.canonical.get(14);
    };

    const offFinal = await run(false);
    const onFinal = await run(true);
    expect(offFinal).toBe(' final listening’s word ');
    expect(onFinal).toBe(' final listening’s word ');
  });

  it('EXAMMOCK-0071 FR-007: flush-ack alone is never confirmed without server submittedAt + finalFlushSecured', () => {
    const liveState = (submittedAt: string | null) => ({
      sitting: { status: 'lrw_in_progress', readingSubmittedAt: submittedAt },
    });

    expect(mockSubmitOutcome({
      state: liveState('2026-12-01T10:00:00Z'),
      section: 'reading',
      observed: true,
      finalFlushSecured: true,
    }).outcome).toBe('confirmed');

    // flush-ack alone (submittedAt still null) stays submitting, NEVER confirmed
    expect(mockSubmitOutcome({
      state: liveState(null),
      section: 'reading',
      observed: true,
      finalFlushSecured: true,
    }).outcome).toBe('submitting');

    // Server closed section without proof of last answer flushed -> closed_unconfirmed
    expect(mockSubmitOutcome({
      state: liveState('2026-12-01T10:00:00Z'),
      section: 'reading',
      observed: true,
      finalFlushSecured: false,
    }).outcome).toBe('closed_unconfirmed');
  });

  it('passes self-tests (drop_last_write, stale_wins_on_reorder, unsaved_nonzero, old_vs_old=0) and 20-seed CI slice', async () => {
    const st = await runMockSelfTests880();
    expect(st.oldVsOldZeroDiff).toBe(true);
    expect(st.caughtDropLastWrite).toBe(true);
    expect(st.caughtStaleWinsOnReorder).toBe(true);
    expect(st.caughtUnsavedNonZero).toBe(true);
    expect(st.passed).toBe(true);

    const seeds = Array.from({ length: 20 }, (_, i) => 885000 + i);
    const fuzz = await runMockSeededFuzz(seeds);
    expect(fuzz.mismatches).toEqual([]);
  });
});
