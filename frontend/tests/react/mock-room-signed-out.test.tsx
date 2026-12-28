// Item 1127 (D-1462): older mock test page, signed out while Writing is saved or
// handed in. The real api.js and the real sign-in box run here; only the server
// is fake. A refused request must never read as "saved" or clear the local copy.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1') }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { SessionExpiredGate } from '@/components/session-expired-gate';

const BOX = 'Answer for Task 1';
const TYPED = 'Typed after the sign-in ran out';
const KEY = 'mock-writing:sit-1:task1';
const localCopy = () => JSON.parse(localStorage.getItem(KEY) || 'null');

/** Answers every request of the mock test over `fetch`, 401 while signed out. */
function fakeServer() {
  const server = {
    signedOut: false, collected: false, timeLeft: 1800, submittedAt: null as string | null,
    kept: { task1: 'Server draft', task2: '' },
    /** Writing requests that arrived, refused ones too. */
    seen: [] as Array<{ what: 'draft' | 'submit' | 'ack'; status: number; at: number }>,
  };
  const sitting = () => ({
    id: 'sit-1', user_id: 'learner-1', status: 'lrw_in_progress', writing_submitted_at: server.submittedAt,
    writing_submission: {
      task1: { text: server.kept.task1, submitted_at: server.submittedAt },
      task2: { text: server.kept.task2, submitted_at: server.submittedAt },
    },
  });
  const answer = (path: string, method: string, body: any): [number, unknown] => {
    if (server.signedOut) return [401, { detail: 'Invalid or expired token' }];
    if (path.endsWith('/sections/writing/flush-ack')) return [200, { acknowledged: true }];
    if (path.endsWith('/sections/writing/submit')) {
      if (server.timeLeft > 0 && !server.collected) return [409, { detail: 'too early' }];
      if (!server.submittedAt) {
        server.kept = { task1: body.task1_text, task2: body.task2_text };
        server.submittedAt = '2026-12-26T10:00:00Z';
      }
      return [200, sitting()];
    }
    if (path.endsWith('/writing')) {
      if (server.collected || server.submittedAt) return [409, { detail: 'collected' }];
      server.kept = { task1: body.task1_text, task2: body.task2_text };
      return [200, {}];
    }
    if (method === 'GET') {
      return [200, {
        sitting: sitting(), exam: { reading_title: 'Mock Exam 01', writing_minutes: 60, review_sla_days: 3 },
        exam_mode: 'sequential', assigned_skills: null, active_section: 'writing',
        collected_section: server.collected ? 'writing' : null,
        section_time_left_seconds: server.collected ? null : server.timeLeft, section_duration_seconds: 3600,
      }];
    }
    return [200, {}];
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname;
    const method = init.method || 'GET';
    const [status, reply] = answer(path, method, init.body ? JSON.parse(String(init.body)) : null);
    const what = path.endsWith('/flush-ack') ? 'ack' : path.endsWith('/sections/writing/submit') ? 'submit'
      : method === 'POST' && path.endsWith('/writing') ? 'draft' : null;
    if (what) server.seen.push({ what, status, at: Date.now() });
    return new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } });
  }));
  return server;
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** The page and, as the learner layout does, the box that asks for a new sign-in. */
async function openWriting() {
  render(<><SessionExpiredGate /><MockExamRunner /></>);
  await advance(100);
  return screen.getByLabelText(BOX) as HTMLTextAreaElement;
}
const boxesShown = () => document.querySelectorAll('[role="alertdialog"]').length;

let announced = 0;
const countAnnounced = () => { announced += 1; };
beforeEach(() => {
  vi.useFakeTimers();
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  localStorage.clear();
  sessionStorage.clear();
  announced = 0;
  window.addEventListener('aver:session-expired', countAnnounced);
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  (window as any).supabase = { createClient: () => ({ auth: {
    getSession: async () => ({ data: { session: { access_token: 'token', user: { id: 'learner-1' } } } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } }) };
  window.eval(readFileSync(resolve(process.cwd(), 'public/js/api.js'), 'utf8'));
  (window as any).initSupabase('https://fake.example.test', 'anon');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.removeEventListener('aver:session-expired', countAnnounced);
  for (const name of ['__AVER_RUNTIME_CONFIG__', 'api', 'supabase', 'initSupabase', '__averSessionExpiredOpen']) delete (window as any)[name];
});

describe('older mock test page, signed out during Writing', () => {
  it('a refused save is not shown as saved, stays unsent on this device, and goes up after sign-in', async () => {
    const server = fakeServer();
    const box = await openWriting();
    server.signedOut = true;
    fireEvent.change(box, { target: { value: TYPED } });
    await advance(16_000);

    expect(server.seen.map((row) => row.status)).toContain(401);
    expect(screen.queryByText(/^Saved at/)).toBeNull();
    expect(screen.getByText(/Not saved to the server/)).toBeTruthy();
    expect(localCopy()).toMatchObject({ text: TYPED, synced: false });
    expect(boxesShown()).toBe(1);
    expect(announced).toBe(1);

    // Signed in again from another tab: the page saves without a key press.
    server.signedOut = false;
    await advance(20_000);
    expect(server.kept.task1).toBe(TYPED);
    expect(localCopy()).toMatchObject({ text: TYPED, synced: true });
    expect(announced).toBe(1);
  });

  it('a refused hand-in keeps the local copy, and the text reaches the server after sign-in', async () => {
    const server = fakeServer();
    server.timeLeft = 12;
    const box = await openWriting();
    server.signedOut = true;
    fireEvent.change(box, { target: { value: TYPED } });
    await advance(14_000);

    expect(server.seen.some((row) => row.what === 'submit' && row.status === 401)).toBe(true);
    expect(localCopy()).toMatchObject({ text: TYPED, synced: false });
    expect(document.body.textContent).not.toMatch(/Section submitted|Writing submitted|Test submitted/i);
    expect(boxesShown()).toBe(1);

    server.signedOut = false;
    server.timeLeft = 0;
    await advance(40_000);
    expect(server.submittedAt).toBeTruthy();
    expect(server.kept.task1).toBe(TYPED);
  });

  it('signing in again on this tab reopens the page with the text and sends it', async () => {
    const server = fakeServer();
    const box = await openWriting();
    server.signedOut = true;
    fireEvent.change(box, { target: { value: TYPED } });
    await advance(16_000);
    cleanup();

    server.signedOut = false;
    expect((await openWriting()).value).toBe(TYPED);
    await advance(1_000);
    expect(server.kept.task1).toBe(TYPED);
  });

  it('a refused collection is not acknowledged: tried every 5 seconds, then sent after sign-in', async () => {
    const server = fakeServer();
    const box = await openWriting();
    fireEvent.change(box, { target: { value: TYPED } });
    server.collected = true;
    // The state read that carries the collection still works; the sign-in ends right after it.
    const get = (window as any).api.get;
    (window as any).api.get = async (path: string) => {
      const reply = await get(path);
      if (reply?.collected_section) server.signedOut = true;
      return reply;
    };
    await advance(8_100);
    const from = Date.now();
    await advance(20_000);

    const tries = server.seen.filter((row) => row.what === 'submit' && row.at >= from - 200);
    expect(tries.length).toBeGreaterThanOrEqual(3);
    tries.slice(1).forEach((row, index) => expect(row.at - tries[index].at).toBeGreaterThanOrEqual(5_000));
    expect(server.seen.some((row) => row.what === 'ack')).toBe(false);
    expect(localCopy()).toMatchObject({ text: TYPED });
    expect(boxesShown()).toBe(1);

    (window as any).api.get = get;
    server.signedOut = false;
    await advance(6_000);
    expect(server.kept.task1).toBe(TYPED);
    expect(server.seen.filter((row) => row.what === 'ack').map((row) => row.status)).toEqual([200]);
  });
});
