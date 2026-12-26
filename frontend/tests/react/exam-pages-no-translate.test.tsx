// Item 1172 (D-1531): the paper stays as it was written when the browser translates
// pages. The mark is in the HTML of the server, before any script runs.
import { act, cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ListeningPage from '@/app/(authed-listening-player)/listening/test/session/page';
import MockExamPage from '@/app/(authed-mock-exam)/mock-exam/page';
import ReadingPage from '@/app/(authed-reading-player)/reading/exam/session/page';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';

const Paper = vi.hoisted(() => () => 'The paper');
vi.mock('@/app/(authed-reading-player)/reading/exam/session/reading-exam-session', () => ({ ReadingExamSession: Paper }));
vi.mock('@/app/(authed-listening-player)/listening/test/session/listening-test-session', () => ({ ListeningTestSession: Paper }));
vi.mock('@/app/(authed-mock-exam)/mock-exam/mock-exam-runner', () => ({ MockExamRunner: Paper, MockExamRunnerLoading: Paper }));

/** The two marks: the HTML attribute, and the class that Google Translate reads. */
const kept = (node: Element) => Boolean(node.closest('.notranslate[translate="no"]'));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([['Reading', ReadingPage], ['Listening', ListeningPage], ['mock test', MockExamPage]])('%s: the server sends the paper marked "do not translate"', (_name, Page) => {
  const html = new DOMParser().parseFromString(renderToString(<Page />), 'text/html');
  const wrap = html.body.firstElementChild!;
  expect(wrap.textContent).toContain('The paper');
  expect(kept(wrap)).toBe(true);
  expect(wrap.getAttribute('lang')).toBe('en');
});

describe('Writing room', () => {
  const open = (timer: Record<string, unknown>) => {
    let ready = () => {};
    const gate = new Promise<void>((done) => { ready = done; });
    const host: RoomHost = {
      api: { patchWith: vi.fn(async () => ({})), postWith: vi.fn(), getWith: vi.fn(async () => ({})) } as any,
      accountId: 'learner-1', isDead: () => false,
      preflight: async () => {
        await gate;
        return {
          kind: 'ready', timer: null,
          data: {
            assignment: { id: 'asg-1', name: 'Invented task', writing_prompts: { task_type: 'task2', title: 'Invented', prompt_text: 'Write.' } },
            draft: { draft_text: '', updated_at: '2026-11-30T08:00:00Z' }, timer,
          },
        } as any;
      },
      reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [],
      storage: () => window.localStorage, tabStorage: () => window.sessionStorage, returnHref: () => null,
    };
    const controller = createWritingRoomController(host, 'asg-1', () => {});
    render(<WritingExamRoom controller={controller} />);
    act(() => { void controller.start(); });
    return { controller, ready };
  };

  it.each([
    ['with no time limit', { is_timed: false }],
    ['with a time limit', { is_timed: true, time_limit_minutes: 40, started_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 2_400_000).toISOString(), remaining_seconds: 2400 }],
  ])('%s: marked while it loads and once it is open', async (_name, timer) => {
    const { controller, ready } = open(timer);
    expect(kept(await screen.findByText('Đang tải…'))).toBe(true);
    ready();
    expect(kept(await screen.findByRole('textbox'))).toBe(true);
    expect(screen.queryByRole('heading', { name: 'Đang tải…' })).toBeNull();
    controller.dispose();
  });
});
