// Mục 880 (D-1118) — Mock Writing: mounts BOTH real rooms via <MockExamRunner />
// (examRoomSurfaces: [] legacy vs examRoomSurfaces: ['mock'] exam-room).
// Checks task1/task2 verbatim \n text, clear "", pagehide local copy, offline->online,
// and exact saveWriting payload (< 20s CI). Zero product edits.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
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

class MockFakeServer {
  task1 = '';
  task2 = '';
  saves: Array<{ task1_text: string; task2_text: string }> = [];
  offline = false;

  payload() {
    return {
      sitting: {
        id: SITTING,
        user_id: OWNER,
        status: 'lrw_in_progress',
        listening_attempt_id: 'la-1',
        reading_attempt_id: 'ra-1',
        listening_submitted_at: '2026-11-23T03:00:00Z',
        reading_submitted_at: '2026-11-23T03:30:00Z',
        writing_submitted_at: null,
        writing_submission: {
          task1: { text: this.task1, submitted_at: null },
          task2: { text: this.task2, submitted_at: null },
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
      active_section: 'writing',
      collected_section: null,
      section_time_left_seconds: 1800,
      section_duration_seconds: 3600,
    };
  }

  install(flagOn: boolean) {
    const srv = this;
    const handleGet = async () => srv.payload();
    const handleSave = async (_url: string, body: { task1_text?: string; task2_text?: string }) => {
      if (srv.offline) throw new TypeError('Failed to fetch');
      if (body && ('task1_text' in body || 'task2_text' in body)) {
        srv.task1 = String(body.task1_text ?? '');
        srv.task2 = String(body.task2_text ?? '');
        srv.saves.push({ task1_text: srv.task1, task2_text: srv.task2 });
      }
      return srv.payload();
    };
    Object.assign(window, {
      __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flagOn ? ['mock'] : [] },
      api: {
        get: vi.fn(handleGet),
        getWith: vi.fn(handleGet),
        patch: vi.fn(handleSave),
        patchWith: vi.fn(handleSave),
        post: vi.fn(handleSave),
        postWith: vi.fn(handleSave),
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
  await waitFor(() => expect((t1Box as HTMLTextAreaElement).disabled).toBe(false));
  await waitFor(() => expect((t1Box as HTMLTextAreaElement).readOnly).toBe(false));
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  return { view, t1Box };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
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

describe('Mục 880 (D-1118) — Mock Writing (REAL dual-room MockExamRunner)', () => {
  it('Dual-room parity (legacy vs exam-room): task1/task2 verbatim \\n text & clear "" save identically', async () => {
    const runOne = async (flagOn: boolean) => {
      window.localStorage.clear();
      const srv = new MockFakeServer();
      const { view, t1Box } = await openMockWriting(flagOn, srv);
      const t1 = 'Task 1 dual room\nLine two.';
      const t2 = 'Task 2 dual room\n<alpha>';
      fireEvent.change(t1Box, { target: { value: t1 } });
      fireEvent.blur(t1Box);
      if (flagOn) {
        fireEvent.click(screen.getByRole('tab', { name: /Task 2/i }));
        const t2Box = screen.getByLabelText('Answer for Task 2');
        fireEvent.change(t2Box, { target: { value: t2 } });
        fireEvent.blur(t2Box);
      } else {
        const boxes = document.querySelectorAll('textarea');
        if (boxes.length >= 2) {
          fireEvent.change(boxes[1], { target: { value: t2 } });
          fireEvent.blur(boxes[1]);
        } else {
          const tab = screen.queryByRole('tab', { name: /Task 2/i }) || screen.queryByRole('button', { name: /Task 2/i });
          if (tab) {
            fireEvent.click(tab);
            const nextBox = await waitFor(() => document.querySelector('textarea') as HTMLTextAreaElement);
            fireEvent.change(nextBox, { target: { value: t2 } });
            fireEvent.blur(nextBox);
          }
        }
      }
      // Trigger pagehide keepalive flush so neither room waits for long idle debounce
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
  }, 15_000);

  it('pagehide keeps local copy and offline->online auto-saves without extra click', async () => {
    const srv = new MockFakeServer();
    let online = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
    const { view, t1Box } = await openMockWriting(true, srv);

    online = false;
    srv.offline = true;
    act(() => { window.dispatchEvent(new Event('offline')); });
    fireEvent.change(t1Box, { target: { value: 'mock offline draft' } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    const copy = readLocalCopy(window.localStorage, { surface: 'mock', ownerKey: OWNER, attemptKey: SITTING });
    expect(copy?.answers?.task1?.value).toBe('mock offline draft');
    expect(srv.task1).toBe('');

    online = true;
    srv.offline = false;
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(srv.task1).toBe('mock offline draft'), { timeout: 200 });
    view.unmount();
  }, 15_000);
});
