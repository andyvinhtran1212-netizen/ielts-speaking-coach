// Item 568 (D-673): the invigilator collects Writing while time is left. The
// server refuses drafts from that moment, so the page must submit the text in
// the boxes and acknowledge only after that submit succeeded.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1') }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

const DRAFT = '/api/mock-exams/sittings/sit-1/writing';
const SUBMIT = '/api/mock-exams/sittings/sit-1/sections/writing/submit';
const ACK = '/api/mock-exams/sittings/sit-1/sections/writing/flush-ack';
const BOX = 'Answer for Task 1';

const refused = (status: number, message: string) => Object.assign(new Error(message), { status });

/** The Writing part of the mock API, with the server's own rules for the pause. */
function fakeServer() {
  const server = {
    collected: false,
    timeLeft: 1800,
    submittedAt: null as string | null,
    kept: { task1: 'Server draft', task2: '' },
    status: 'lrw_in_progress',
    /** `false`: a server from before this change, which refuses every early submit. */
    acceptsEarlySubmit: true,
    failSubmits: 0,
    holdSubmit: null as Promise<void> | null,
    order: [] as string[],
    drafts: [] as any[],
    submits: [] as any[],
  };
  const submission = () => ({
    task1: { text: server.kept.task1, submitted_at: server.submittedAt },
    task2: { text: server.kept.task2, submitted_at: server.submittedAt },
  });
  const sitting = () => ({
    id: 'sit-1', user_id: 'learner-1', status: server.status,
    writing_submission: submission(), writing_submitted_at: server.submittedAt,
  });
  const get = async () => structuredClone({
    sitting: sitting(),
    exam: { reading_title: 'Mock Exam 01', writing_minutes: 60, review_sla_days: 3 },
    exam_mode: 'sequential', assigned_skills: null, active_section: 'writing',
    collected_section: server.collected ? 'writing' : null,
    section_time_left_seconds: server.collected ? null : server.timeLeft,
    section_duration_seconds: 3600,
  });
  const post = async (path: string, body: any) => {
    if (path === DRAFT) {
      server.drafts.push(body);
      if (server.collected || server.submittedAt) throw refused(409, 'Phần Writing đã được thu bài');
      server.kept = { task1: body.task1_text, task2: body.task2_text };
      return {};
    }
    if (path === SUBMIT) {
      server.submits.push(body);
      if (server.holdSubmit) await server.holdSubmit;
      if (server.failSubmits > 0) {
        server.failSubmits -= 1;
        server.order.push('submit-failed');
        throw refused(503, 'temporary failure');
      }
      if (!server.submittedAt) {
        if (server.timeLeft > 0 && !(server.collected && server.acceptsEarlySubmit)) {
          server.order.push('submit-refused');
          throw refused(409, 'Chưa hết giờ phần writing');
        }
        server.kept = { task1: body.task1_text, task2: body.task2_text };
        server.submittedAt = '2026-12-22T10:00:00Z';
      }
      server.order.push('submit');
      return structuredClone(sitting());
    }
    if (path === ACK) {
      server.order.push('ack');
      return { acknowledged: true, settled: Boolean(server.submittedAt) };
    }
    return {};
  };
  (window as any).api = { get, getWith: get, post, postWith: post };
  return server;
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** The page learns about the collection from its next 8-second state read. */
const readState = () => advance(8_100);
/** ...or at once, when the browser reports the connection is back. */
const readStateNow = () => act(async () => {
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
});

async function openWriting(room: boolean) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['mock'] : [] };
  render(<MockExamRunner />);
  await advance(50);
  // The room may be a lazily loaded part of the page.
  await act(async () => { await vi.dynamicImportSettled(); });
  await advance(50);
  return screen.getByLabelText(BOX) as HTMLTextAreaElement;
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

describe.each([['old page', false], ['exam room', true]])('early Writing collection, %s', (_name, room) => {
  it('submits every word in the boxes once, sends no draft, then acknowledges', async () => {
    const server = fakeServer();
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Typed after the last draft' } });
    server.collected = true;
    await readState();
    await advance(30_000);

    expect(server.submits).toEqual([{ task1_text: 'Typed after the last draft', task2_text: '' }]);
    expect(server.drafts).toEqual([]);
    expect(server.order).toEqual(['submit', 'ack']);
    expect(server.kept.task1).toBe('Typed after the last draft');
    expect(screen.queryByText(/Saving your final answers/)).toBeNull();
  });

  it('a failed submit is retried each second and nothing is acknowledged before it succeeds', async () => {
    const server = fakeServer();
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Typed after the last draft' } });
    server.collected = true;
    server.failSubmits = 3;
    await readState();
    await advance(2_500);

    expect(server.order).toEqual(['submit-failed', 'submit-failed', 'submit-failed']);
    expect(screen.getByLabelText(BOX)).toHaveProperty('value', 'Typed after the last draft');
    expect(document.body.textContent).not.toMatch(/Section submitted|Writing submitted|Test submitted/i);

    await advance(1_000);
    expect(server.order).toEqual(['submit-failed', 'submit-failed', 'submit-failed', 'submit', 'ack']);
    expect(server.drafts).toEqual([]);
    expect(server.kept.task1).toBe('Typed after the last draft');
  });

  it('a submit already on its way when the collection starts is not sent twice', async () => {
    const server = fakeServer();
    server.timeLeft = 2;
    let release = () => {};
    server.holdSubmit = new Promise((resolve) => { release = resolve; });
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Time is up' } });
    server.timeLeft = 0;
    await advance(2_600);
    expect(server.submits).toHaveLength(1);

    server.collected = true;
    await readStateNow();
    await advance(3_000);
    expect(server.submits).toHaveLength(1);
    expect(server.order).toEqual([]);

    release();
    await advance(3_000);
    expect(server.submits).toHaveLength(1);
    expect(server.kept.task1).toBe('Time is up');
  });

  it('takes over from a submit waiting for its next retry instead of leaving the invigilator waiting', async () => {
    const server = fakeServer();
    server.timeLeft = 1;
    server.failSubmits = 2;
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Time is up' } });
    server.timeLeft = 0;
    // 0:00 submit fails, the 2 s retry fails, the next one is 5 s away.
    await advance(3_700);
    expect(server.order).toEqual(['submit-failed', 'submit-failed']);

    server.collected = true;
    await readStateNow();
    await advance(100);
    expect(server.order).toEqual(['submit-failed', 'submit-failed', 'submit', 'ack']);
    await advance(20_000);
    expect(server.submits).toHaveLength(3);
  });

  it.each([
    ['this tab never typed', null],
    ['everything typed here was saved', 'Saved from this tab'],
  ])('leaves a newer text from another tab alone: %s', async (_case, typed) => {
    const server = fakeServer();
    const box = await openWriting(room);
    if (typed) {
      fireEvent.change(box, { target: { value: typed } });
      await advance(15_500);
      expect(server.kept.task1).toBe(typed);
    }
    server.kept = { task1: 'Newer text from another tab', task2: 'And its Task 2' };
    server.collected = true;
    await readState();
    await advance(5_000);

    expect(server.submits).toEqual([]);
    expect(server.order).toEqual(['ack']);
    expect(server.kept).toEqual({ task1: 'Newer text from another tab', task2: 'And its Task 2' });
    expect(screen.queryByText(/Saving your final answers/)).toBeNull();
  });

  it('a submit that ran out of retries is still sent by the collection', async () => {
    const server = fakeServer();
    server.timeLeft = 1;
    server.failSubmits = 5;
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Time is up' } });
    server.timeLeft = 0;
    await advance(room ? 19_000 : 38_500);
    server.failSubmits = 0;
    server.order.length = 0;
    server.collected = true;
    await readStateNow();
    await advance(1_500);
    // The old page's own resend can get there first; the stamp then stands in for the ack.
    expect(server.order[0]).toBe('submit');
    expect(server.order.filter((step) => step === 'submit')).toHaveLength(1);
    expect(server.kept.task1).toBe('Time is up');
  });

  it('keeps the text on this device when the server closed the section with an older draft', async () => {
    const server = fakeServer();
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Typed after the last draft' } });
    server.collected = true;
    server.failSubmits = 1;
    await readState();
    // The sweep closed the section before the retry reached the server.
    server.submittedAt = '2026-12-22T10:00:00Z';
    server.status = 'lrw_submitted';
    await advance(1_500);

    expect(server.kept.task1).toBe('Server draft');
    expect(Object.values({ ...localStorage }).join(' ')).toContain('Typed after the last draft');
  });

  it('with a server from before this change: never acknowledges text the server refused', async () => {
    const server = fakeServer();
    server.acceptsEarlySubmit = false;
    const box = await openWriting(room);
    fireEvent.change(box, { target: { value: 'Typed after the last draft' } });
    server.collected = true;
    await readState();
    await advance(2_500);

    expect(server.order).not.toContain('ack');
    expect(server.order).not.toContain('submit');
    expect(screen.getByLabelText(BOX)).toHaveProperty('value', 'Typed after the last draft');
  });
});

describe('exam room: "submitted" only when the server holds this text (FR-007 F1)', () => {
  const SUBMITTED = /Your test has been submitted/;
  const CLOSED = /This section was closed by our server/;

  it('timer submit: not said while the request is out, said once it is answered', async () => {
    const server = fakeServer();
    server.timeLeft = 2;
    let release = () => {};
    server.holdSubmit = new Promise((resolve) => { release = resolve; });
    const box = await openWriting(true);
    fireEvent.change(box, { target: { value: 'Time is up' } });
    server.timeLeft = 0;
    await advance(3_000);
    expect(server.submits).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(SUBMITTED);

    release();
    await advance(100);
    expect(server.kept.task1).toBe('Time is up');
    expect(document.body.textContent).toMatch(SUBMITTED);
  });

  it('timer submit that never got through, then closed by the server: closed, not submitted', async () => {
    const server = fakeServer();
    server.timeLeft = 2;
    server.failSubmits = 1;
    const box = await openWriting(true);
    fireEvent.change(box, { target: { value: 'Time is up' } });
    server.timeLeft = 0;
    await advance(2_600);
    expect(server.order).toEqual(['submit-failed']);
    server.submittedAt = '2026-12-22T10:00:00Z';
    await advance(9_000);
    expect(document.body.textContent).toMatch(CLOSED);
    expect(document.body.textContent).not.toMatch(SUBMITTED);
  });

  it('early collection: submitted once the text is in', async () => {
    const server = fakeServer();
    const box = await openWriting(true);
    fireEvent.change(box, { target: { value: 'Typed after the last draft' } });
    server.collected = true;
    await readState();
    await advance(500);
    expect(document.body.textContent).toMatch(SUBMITTED);
  });

  it('early collection closed with an older draft: closed, not submitted', async () => {
    const server = fakeServer();
    const box = await openWriting(true);
    fireEvent.change(box, { target: { value: 'Typed after the last draft' } });
    server.collected = true;
    server.failSubmits = 1;
    await readState();
    server.submittedAt = '2026-12-22T10:00:00Z';
    await advance(1_500);
    expect(document.body.textContent).toMatch(CLOSED);
    expect(document.body.textContent).not.toMatch(SUBMITTED);
  });
});
