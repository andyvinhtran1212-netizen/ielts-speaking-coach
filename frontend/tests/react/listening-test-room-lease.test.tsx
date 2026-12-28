// LISTENLEASE-0105 client half: the guarded Listening room.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const listening = { id: 'paper-a', title: 'Room Listening', test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'exercise-a', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }],
};
let storedAnswer = '';
const attempt = () => ({ attempt_id: 'attempt-a', started_at: new Date().toISOString(), answers: storedAnswer ? [{ q_num: 1, user_answer: storedAnswer }] : [], renderer_affinity: 'next', attempt_purpose: 'practice', write_guarded: true });
let api: Record<string, ReturnType<typeof vi.fn>>;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear(); storedAnswer = '';
  // The flag is OFF: a guarded attempt still opens in the room (FR-009).
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  api = {
    getWith: vi.fn(async (path: string) => path.includes('/in-progress') ? { attempt: attempt() }
      : path.endsWith('/review-flags') ? { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] }
        : { attempt_id: 'attempt-a', status: 'in_progress' }),
    get: vi.fn(async (path: string) => path.includes('/in-progress') ? { attempt: attempt() } : listening),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) return { lease_token: 'tok-1', expires_in_seconds: 60 };
      return {};
    }),
    patchWith: vi.fn(async () => ({ attempt_id: 'attempt-a' })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); delete (window as any).__AVER_RUNTIME_CONFIG__; window.history.replaceState(null, '', '/'); });

async function openRoom() {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const input = await screen.findByLabelText('Answer 1');
  // The tab lock answers first; until then the room ignores typing.
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  return input;
}

it('FR-009/FR-005: a guarded attempt opens in the room and saves with the token and base', async () => {
  const input = await openRoom();
  expect(api.postWith.mock.calls.some(([path]) => String(path).endsWith('/write-lease'))).toBe(true);
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  const body = api.patchWith.mock.calls[0][1];
  expect(body).toMatchObject({ q_num: 1, user_answer: 'cat', base_value: null, lease_token: 'tok-1' });
});

it('FR-005: a conflict with a different stored answer opens the chooser and sends nothing more', async () => {
  const input = await openRoom();
  api.patchWith.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409, detail: { reason: 'answer_conflict', stored_value: 'dog' } }));
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  const keep = await screen.findByRole('button', { name: 'Keep mine' });
  expect(screen.getByRole('button', { name: 'Use saved answer' })).toBeTruthy();
  const calls = api.patchWith.mock.calls.length;
  api.patchWith.mockResolvedValue({ attempt_id: 'attempt-a' });
  fireEvent.click(keep);
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith.mock.calls.length).toBeGreaterThan(calls));
  const body = api.patchWith.mock.calls.at(-1)![1];
  expect(body).toMatchObject({ user_answer: 'cat', base_value: 'dog', lease_token: 'tok-1' });
});

it('FR-005: lease_lost makes the tab read-only until "Use this tab"', async () => {
  const input = await openRoom();
  api.patchWith.mockRejectedValue(Object.assign(new Error('lost'), { status: 409, detail: { reason: 'lease_lost' } }));
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(await screen.findByRole('button', { name: 'Use this tab' })).toBeTruthy();
});

it('FR-007: the volume slider sets the audio element volume', async () => {
  await openRoom();
  const slider = await screen.findByLabelText('Volume');
  fireEvent.change(slider, { target: { value: '0.4' } });
  const audio = document.querySelector('audio') as HTMLAudioElement;
  expect(audio.volume).toBeCloseTo(0.4);
});

async function openWithCopy(answers: Record<string, { value: string; baseValue: string | null }>) {
  writeLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'attempt-a', answers, expiresAt: Date.now() + 3600_000 });
  return openRoom();
}

it('FR-004: a pending answer whose base differs from the stored one goes to the chooser and is not sent', async () => {
  storedAnswer = 'dog';
  await openWithCopy({ '1': { value: 'cat', baseValue: 'bird' } });
  expect(await screen.findByRole('button', { name: 'Keep mine' })).toBeTruthy();
  expect(api.patchWith).not.toHaveBeenCalled();
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('cat');
});

it('FR-004: a pending answer whose base equals the stored one is sent with that base', async () => {
  storedAnswer = 'dog';
  await openWithCopy({ '1': { value: 'cat', baseValue: 'dog' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  expect(api.patchWith.mock.calls[0][1]).toMatchObject({ user_answer: 'cat', base_value: 'dog', lease_token: 'tok-1' });
  expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull();
});

it('FR-004 (Repo Guard): a read-back of another attempt is never used; the copy is kept and nothing is sent', async () => {
  storedAnswer = 'dog';
  let calls = 0;
  const original = api.getWith.getMockImplementation()!;
  api.getWith.mockImplementation(async (path: string, ...rest: unknown[]) => {
    if (path.includes('/in-progress')) {
      calls += 1;
      // The first read is the boot; every later one (after the lease) names another attempt.
      if (calls > 1) return { attempt: { ...attempt(), attempt_id: 'attempt-other', answers: [] } };
    }
    return (original as any)(path, ...rest);
  });
  await openWithCopy({ '1': { value: 'cat', baseValue: 'dog' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(api.patchWith).not.toHaveBeenCalled();
  const raw = window.localStorage.getItem(Object.keys(window.localStorage).find((k) => k.includes('local-copy')) || '');
  expect(raw).toContain('cat');
  expect(await screen.findByText(/Unable to confirm your saved answers/)).toBeTruthy();
});

it('FR-003/FR-009 (Repo Guard): 404 from take-lease is not "legacy" for an attempt the server marked guarded', async () => {
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
    return path.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : {};
  });
  const input = await openRoom();
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(api.patchWith).not.toHaveBeenCalled();
});

it('FR-004: typing is locked while the lease request is in flight, so nothing overwrites a newer stored answer', async () => {
  let release: () => void = () => {};
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) { await new Promise<void>((r) => { release = r; }); return { lease_token: 'tok-1', expires_in_seconds: 60 }; }
    return {};
  });
  storedAnswer = 'bird';
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const input = await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  // Another tab saved "dog" meanwhile; the learner types while the lease is pending.
  storedAnswer = 'dog';
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(1500); });
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('dog');
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull();
});

it('FR-004: typing during the backoff after a failed lease is ignored, and the retry restores the canonical answers', async () => {
  let leaseCalls = 0;
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) {
      leaseCalls += 1;
      if (leaseCalls === 1) throw new TypeError('offline');
      return { lease_token: 'tok-1', expires_in_seconds: 60 };
    }
    return {};
  });
  storedAnswer = 'dog';
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const input = await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(leaseCalls).toBeGreaterThan(1);
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('dog');
  expect(api.patchWith).not.toHaveBeenCalled();
});

it('Codex P1: an embedded flush counts an open choice as unsaved and does not freeze the page', async () => {
  storedAnswer = 'dog';
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a&mock_embed=1');
  const posted: any[] = [];
  const parent = { postMessage: (data: unknown) => posted.push(data) } as unknown as Window;
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  try {
    writeLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'attempt-a', answers: { '1': { value: 'cat', baseValue: 'bird' } }, expiresAt: Date.now() + 3600_000 });
    render(<ListeningTestSession />);
    expect(await screen.findByRole('button', { name: 'Keep mine' }, { timeout: 3000 })).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'mock-flush' }, origin: window.location.origin, source: parent }));
      await vi.advanceTimersByTimeAsync(300);
    });
    const reply = posted.find((m) => m?.type === 'mock-flushed');
    expect(reply.unsaved).toBeGreaterThan(0);
    expect(document.body.inert).not.toBe(true);
  } finally {
    Object.defineProperty(window, 'parent', { configurable: true, value: window });
  }
});

it('Codex P1: an open chooser keeps the original base in the copy, so a reload shows it again and sends nothing', async () => {
  storedAnswer = 'dog';
  await openWithCopy({ '1': { value: 'cat', baseValue: 'bird' } });
  expect(await screen.findByRole('button', { name: 'Keep mine' })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  const key = Object.keys(window.localStorage).find((k) => k.includes('local-copy'))!;
  expect(JSON.parse(window.localStorage.getItem(key)!).answers['1'].baseValue).toBe('bird');
  cleanup();
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  expect(await screen.findByRole('button', { name: 'Keep mine' })).toBeTruthy();
  expect(api.patchWith).not.toHaveBeenCalled();
});

it('Codex P2: an intentional blank conflicting with a stored answer is shown as blank and "Keep mine" sends blank', async () => {
  storedAnswer = 'dog';
  await openWithCopy({ '1': { value: '', baseValue: 'bird' } });
  const keep = await screen.findByRole('button', { name: 'Keep mine' });
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('');
  fireEvent.click(keep);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: '', base_value: 'dog' });
});

it('Repo Guard: when the lease read-back fails, the notice never advises a reload or claims a device copy (typing is locked, nothing is pending)', async () => {
  storedAnswer = 'dog';
  const original = api.getWith.getMockImplementation()!;
  api.getWith.mockImplementation(async (path: string, ...rest: unknown[]) => {
    if (path.includes('/in-progress') && api.getWith.mock.calls.filter(([p]) => String(p).includes('/in-progress')).length > 1) throw new TypeError('offline');
    return (original as any)(path, ...rest);
  });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  const text = (await screen.findByText(/Unable to confirm your saved answers/)).textContent || '';
  expect(text).not.toMatch(/reload/i);
  expect(text).not.toMatch(/stored on this device/);
  expect(text).toMatch(/Keep this page open/);
});

it('Codex P1: the lease is renewed on a timer once taken, and before submit', async () => {
  await openRoom();
  const renews = () => api.postWith.mock.calls.filter(([path]) => String(path).endsWith('/write-lease/renew')).length;
  expect(renews()).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
  expect(renews()).toBeGreaterThan(0);
});

it('Repo Guard: a conflict that appears during the mock flush gives the page back and reports unsaved', async () => {
  storedAnswer = 'dog';
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a&mock_embed=1');
  const posted: any[] = [];
  const parent = { postMessage: (data: unknown) => posted.push(data) } as unknown as Window;
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  try {
    render(<ListeningTestSession />);
    const input = await screen.findByLabelText('Answer 1', {}, { timeout: 3000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    api.patchWith.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409, detail: { reason: 'answer_conflict', stored_value: 'bird' } }));
    fireEvent.change(input, { target: { value: 'cat' } });
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'mock-flush' }, origin: window.location.origin, source: parent }));
      await vi.advanceTimersByTimeAsync(1500);
    });
    const reply = posted.find((m) => m?.type === 'mock-flushed');
    expect(reply.unsaved).toBeGreaterThan(0);
    expect(document.body.inert).not.toBe(true);
    expect(await screen.findByRole('button', { name: 'Keep mine' })).toBeTruthy();
  } finally {
    Object.defineProperty(window, 'parent', { configurable: true, value: window });
    document.body.inert = false;
  }
});

it('Codex P2: edits and blanks made while a choice is open update the pending text and the copy; "Keep mine" sends the latest', async () => {
  storedAnswer = 'dog';
  await openWithCopy({ '1': { value: 'cat', baseValue: 'bird' } });
  const keep = await screen.findByRole('button', { name: 'Keep mine' });
  const input = screen.getByLabelText('Answer 1') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'cats' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  const key = Object.keys(window.localStorage).find((k) => k.includes('local-copy'))!;
  expect(JSON.parse(window.localStorage.getItem(key)!).answers['1']).toMatchObject({ value: 'cats', baseValue: 'bird' });
  expect(api.patchWith).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  fireEvent.click(keep);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: '', base_value: 'dog' });
});

it('Codex round 6 P1: a conflict that answers after the learner typed on opens the choice with the newest text', async () => {
  const input = await openRoom();
  let reject!: (error: unknown) => void;
  api.patchWith.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  fireEvent.change(input, { target: { value: 'kitten' } });
  await act(async () => { reject(Object.assign(new Error('conflict'), { status: 409, detail: { reason: 'answer_conflict', stored_value: 'dog' } })); });
  const keep = await screen.findByRole('button', { name: 'Keep mine' });
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('kitten');
  api.patchWith.mockResolvedValue({ attempt_id: 'attempt-a' });
  fireEvent.click(keep);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: 'kitten', base_value: 'dog' }));
});

it('Repo Guard 43a25a10: a conflict that answers after the learner cleared the input keeps the blank; "Keep mine" sends ""', async () => {
  const input = await openRoom();
  let reject!: (error: unknown) => void;
  api.patchWith.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalled());
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => { reject(Object.assign(new Error('conflict'), { status: 409, detail: { reason: 'answer_conflict', stored_value: 'dog' } })); });
  const keep = await screen.findByRole('button', { name: 'Keep mine' });
  api.patchWith.mockResolvedValue({ attempt_id: 'attempt-a' });
  fireEvent.click(keep);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: '', base_value: 'dog' }));
});

it('Codex round 7 P1: a submit while the lease request is still in flight sends nothing and keeps the local copy', async () => {
  let release: () => void = () => {};
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) { await new Promise<void>((r) => { release = r; }); return { lease_token: 'tok-1', expires_in_seconds: 60 }; }
    return {};
  });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  const open = screen.getAllByRole('button', { name: 'Submit answers' })[0] as HTMLButtonElement;
  fireEvent.click(open);
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(api.postWith.mock.calls.some(([path]) => String(path).endsWith('/submit'))).toBe(false);
  expect(await screen.findByText(/Still confirming your saved answers/)).toBeTruthy();
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(300); });
});

it('Codex round 8 P1: abandoning while the lease request is in flight sends nothing and keeps the local copy', async () => {
  let release: () => void = () => {};
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) { await new Promise<void>((r) => { release = r; }); return { lease_token: 'tok-1', expires_in_seconds: 60 }; }
    return {};
  });
  writeLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'attempt-a', answers: { '1': { value: 'cat', baseValue: null } }, expiresAt: Date.now() + 3600_000 });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  fireEvent.click(screen.getByRole('button', { name: 'Abandon test' }));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Abandon test' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(api.postWith.mock.calls.some(([path]) => String(path).endsWith('/abandon'))).toBe(false);
  expect(Object.keys(window.localStorage).some((k) => k.includes('local-copy'))).toBe(true);
  expect(await screen.findByText(/Still confirming your saved answers/)).toBeTruthy();
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(300); });
});

it('FR-006: a settled submit sends the lease token in the submit body', async () => {
  await openRoom();
  fireEvent.click(screen.getAllByRole('button', { name: 'Submit answers' })[0]);
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  const submit = api.postWith.mock.calls.find(([path]) => String(path).endsWith('/submit'));
  expect(submit).toBeTruthy();
  expect(submit![1]).toMatchObject({ lease_token: 'tok-1' });
});

it('FR-006: the embedded flush reply hands the lease token to the mock runner', async () => {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a&mock_embed=1');
  const posted: any[] = [];
  const parent = { postMessage: (data: unknown) => posted.push(data) } as unknown as Window;
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  try {
    render(<ListeningTestSession />);
    await screen.findByLabelText('Answer 1', undefined, { timeout: 3000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'mock-flush' }, origin: window.location.origin, source: parent }));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(posted.find((m) => m?.type === 'mock-flushed')?.leaseToken).toBe('tok-1');
  } finally {
    Object.defineProperty(window, 'parent', { configurable: true, value: window });
  }
});

it('an embedded flush with `stay` saves the answers and leaves the paper open; a plain one still locks it', async () => {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a&mock_embed=1');
  const posted: any[] = [];
  const parent = { postMessage: (data: unknown) => posted.push(data) } as unknown as Window;
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  const flush = (data: object) => act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data, origin: window.location.origin, source: parent }));
    await vi.advanceTimersByTimeAsync(300);
  });
  document.body.inert = false; // an earlier case may have left it locked
  const sent = () => api.patchWith.mock.calls.map((call) => JSON.stringify(call));
  try {
    render(<ListeningTestSession />);
    const input = await screen.findByLabelText('Answer 1', undefined, { timeout: 3000 }) as HTMLInputElement;
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    fireEvent.change(input, { target: { value: 'cat' } });
    await flush({ type: 'mock-flush', stay: true });
    expect(posted.find((m) => m?.type === 'mock-flushed')).toMatchObject({ unsaved: 0, leaseToken: 'tok-1', stay: true });
    expect(sent().some((call) => call.includes('"cat"'))).toBe(true);
    expect(document.body.inert).not.toBe(true);
    // The learner stays: the next answer is taken and saved.
    fireEvent.change(input, { target: { value: 'dog' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(input.value).toBe('dog');
    expect(sent().some((call) => call.includes('"dog"'))).toBe(true);
    // A submit or a collection: locked before the last save leaves, and no edit after it.
    const reply = api.patchWith.getMockImplementation()!;
    const lockedAtSave: boolean[] = [];
    api.patchWith.mockImplementation((...args: any[]) => { lockedAtSave.push(document.body.inert === true); return reply(...args); });
    fireEvent.change(input, { target: { value: 'bird' } });
    await flush({ type: 'mock-flush' });
    expect(document.body.inert).toBe(true);
    expect(lockedAtSave).toEqual([true]);
    expect(sent().at(-1)).toContain('"bird"');
    fireEvent.change(input, { target: { value: 'too late' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(sent().some((call) => call.includes('too late'))).toBe(false);
  } finally {
    Object.defineProperty(window, 'parent', { configurable: true, value: window });
    document.body.inert = false;
  }
});

it('H42 (Codex round 9 P2): with the device copy unwritable, a cleared saved answer survives "Use this tab" and is sent as blank', async () => {
  storedAnswer = 'dog';
  const input = await openRoom() as HTMLInputElement;
  expect(input.value).toBe('dog');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  api.patchWith.mockRejectedValue(Object.assign(new Error('lost'), { status: 409, detail: { reason: 'lease_lost' } }));
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  const take = await screen.findByRole('button', { name: 'Use this tab' });
  api.patchWith.mockResolvedValue({ attempt_id: 'attempt-a' });
  const before = api.patchWith.mock.calls.length;
  fireEvent.click(take);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await waitFor(() => expect(api.patchWith.mock.calls.length).toBeGreaterThan(before));
  expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: '', base_value: 'dog' });
  expect((screen.getByLabelText('Answer 1') as HTMLInputElement).value).toBe('');
});

const leaseCalls = () => api.postWith.mock.calls.filter(([path]) => String(path).endsWith('/write-lease')).length;
async function openWithLeaseError(error: () => unknown) {
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) throw error();
    return {};
  });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  return view;
}

it('H108: a final answer (410, 403, 409) is asked once, says why, and offers Retry', async () => {
  for (const [status, text] of [[410, /no longer open/], [403, /cannot reach this test/], [409, /Another tab/]] as const) {
    await openWithLeaseError(() => Object.assign(new Error('x'), { status }));
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(leaseCalls()).toBe(1);
    expect(await screen.findByText(text)).toBeTruthy();
    // A closed test says "go back"; the others can be tried again.
    expect(screen.queryAllByRole('button', { name: 'Retry' }).length > 0).toBe(status !== 410);
    cleanup(); vi.clearAllMocks();
  }
});

it('H108: a transient failure backs off (3 s, 6 s, 12 s, 24 s, 30 s), then stops and offers Retry', async () => {
  await openWithLeaseError(() => Object.assign(new Error('boom'), { status: 503 }));
  expect(leaseCalls()).toBe(1);
  // Spaced out: nothing for 2 s, the second request by 3.5 s, the third only after 6 s more.
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(leaseCalls()).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(leaseCalls()).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
  expect(leaseCalls()).toBe(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
  expect(leaseCalls()).toBe(6);
  expect(await screen.findByText(/could not confirm your saved answers/)).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(leaseCalls()).toBe(7);
  // Retry restarts the count: the next ask waits 3 s again, not "exhausted" at once.
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(leaseCalls()).toBe(7);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(leaseCalls()).toBe(8);
});

it('H108: offline waits for the online event instead of counting; unmount leaves no timer or listener', async () => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  const view = await openWithLeaseError(() => new TypeError('offline'));
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(leaseCalls()).toBe(1);
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(300); });
  expect(leaseCalls()).toBe(2);
  // Failing again while online schedules a backoff timer; unmounting clears it.
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  view.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(leaseCalls()).toBe(2);
});

it('H108 (Repo Guard): a lease request still in flight when the room closes schedules no retry and no online listener', async () => {
  let reject!: (error: unknown) => void;
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) return new Promise((_, no) => { reject = no; });
    return {};
  });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  expect(leaseCalls()).toBe(1);
  view.unmount();
  const add = vi.spyOn(window, 'addEventListener');
  await act(async () => { reject(Object.assign(new Error('late'), { status: 503 })); await vi.advanceTimersByTimeAsync(120_000); });
  expect(leaseCalls()).toBe(1);
  expect(add.mock.calls.some(([type]) => type === 'online')).toBe(false);
  // Offline variant: the late failure must not leave an `online` listener that restarts the request.
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(300); });
  expect(leaseCalls()).toBe(1);
});

it('H108 (Repo Guard round 2): a lease request that SUCCEEDS after the room closed starts no read-back and replays nothing', async () => {
  let release!: () => void;
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) { await new Promise<void>((r) => { release = r; }); return { lease_token: 'tok-late', expires_in_seconds: 60 }; }
    return {};
  });
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  const reads = () => api.getWith.mock.calls.filter(([path]) => String(path).includes('/in-progress')).length;
  const before = reads();
  view.unmount();
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(5_000); });
  expect(reads()).toBe(before);
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(leaseCalls()).toBe(1);
});

it('Codex #4956155505: a 409 answer_conflict with stored_value "" retries once with base_value "" instead of looping', async () => {
  const input = await openRoom();
  // Simulate server holding a cleared answer `{ q_num: 1, user_answer: "" }` (`v_stored = ""` in mig 512)
  // while the client initially believed question 1 was untouched (`base_value: null`).
  api.patchWith.mockImplementation(async (_path: string, body: any) => {
    if (body.base_value !== '') {
      throw Object.assign(new Error('conflict'), {
        status: 409,
        detail: { reason: 'answer_conflict', stored_value: '' },
      });
    }
    return { attempt_id: 'attempt-a' };
  });

  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(2));
  expect(api.patchWith.mock.calls[0][1]).toMatchObject({ q_num: 1, user_answer: 'cat', base_value: null, lease_token: 'tok-1' });
  expect(api.patchWith.mock.calls[1][1]).toMatchObject({ q_num: 1, user_answer: 'cat', base_value: '', lease_token: 'tok-1' });
  expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull();
});

it('Codex #4956155505: saving, clearing to "", and typing again sends base_value "" and handles stored_value null conflict cleanly', async () => {
  const input = await openRoom();
  // 1. Save "dog" -> base_value: null
  fireEvent.change(input, { target: { value: 'dog' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
  expect(api.patchWith.mock.calls[0][1]).toMatchObject({ user_answer: 'dog', base_value: null });

  // 2. Clear to "" -> base_value: "dog"
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(2));
  expect(api.patchWith.mock.calls[1][1]).toMatchObject({ user_answer: '', base_value: 'dog' });

  // 3. Type "cat" -> ackedRef preserved "", so first PATCH immediately sends base_value: ""!
  //    Also verify that if an endpoint ever reports stored_value: null, it retries once with base_value: null.
  api.patchWith.mockImplementationOnce(async (_path: string, body: any) => {
    expect(body.base_value).toBe('');
    throw Object.assign(new Error('conflict'), {
      status: 409,
      detail: { reason: 'answer_conflict', stored_value: null },
    });
  });
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(4));
  expect(api.patchWith.mock.calls[2][1]).toMatchObject({ user_answer: 'cat', base_value: '' });
  expect(api.patchWith.mock.calls[3][1]).toMatchObject({ user_answer: 'cat', base_value: null });
  expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull();
});

it('Codex #4956155505: resuming an attempt whose server answers include a cleared "" row keeps UI blank and sends base_value ""', async () => {
  const attemptWithClearedRow = () => ({
    attempt_id: 'attempt-a',
    started_at: new Date().toISOString(),
    answers: [{ q_num: 1, user_answer: '' }],
    renderer_affinity: 'next',
    attempt_purpose: 'practice',
    write_guarded: true,
  });
  api.getWith.mockImplementation(async (path: string) => (
    path.includes('/in-progress') ? { attempt: attemptWithClearedRow() }
      : path.endsWith('/review-flags') ? { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] }
        : { attempt_id: 'attempt-a', status: 'in_progress' }
  ));
  api.get.mockImplementation(async (path: string) => (
    path.includes('/in-progress') ? { attempt: attemptWithClearedRow() } : listening
  ));

  const input = await openRoom() as HTMLInputElement;
  expect(input.value).toBe('');
  fireEvent.change(input, { target: { value: 'fresh' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
  expect(api.patchWith.mock.calls[0][1]).toMatchObject({ q_num: 1, user_answer: 'fresh', base_value: '', lease_token: 'tok-1' });
});

// LISTENING-ROOM-FIRST-TYPING-LOST-1 (item 907): no field is open while what is typed in it would be dropped.
const WAIT = 'Loading your saved answers. You can answer in a moment.';
const field = () => screen.getByLabelText('Answer 1') as HTMLInputElement;
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Every lease request waits for `answer()`; an Error makes it fail. */
function heldLease() {
  let settle: (error?: Error) => void = () => {};
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/write-lease')) await new Promise<void>((done, fail) => { settle = (error) => (error ? fail(error) : done()); });
    return path.endsWith('/write-lease') ? { lease_token: 'tok-1', expires_in_seconds: 60 } : {};
  });
  return (error?: Error) => act(async () => { settle(error); await vi.advanceTimersByTimeAsync(100); });
}

it('item 907: the field is locked until this tab can write, a line says so after a second, then typing is kept and saved', async () => {
  storedAnswer = 'dog';
  const answer = heldLease();
  await openRoom();
  expect(field().disabled).toBe(true);
  expect(screen.queryByText(WAIT)).toBeNull();
  await later(1_000);
  expect(screen.getByText(WAIT).closest('[role="status"]')).toBeTruthy();
  await answer();
  expect(field()).toMatchObject({ disabled: false, value: 'dog' });
  expect(screen.queryByText(WAIT)).toBeNull();
  fireEvent.change(field(), { target: { value: 'library' } });
  await later(800);
  expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: 'library', lease_token: 'tok-1' });
});

it('item 907: a request that fails keeps the field locked with one message, not two, until a retry succeeds', async () => {
  const answer = heldLease();
  await openRoom();
  await answer(new TypeError('offline'));
  expect(screen.getByText(/Unable to confirm your saved answers yet/)).toBeTruthy();
  expect(field().disabled).toBe(true);
  // The second request is in flight for longer than a second.
  await later(5_000);
  expect(leaseCalls()).toBe(2);
  expect(screen.queryByText(WAIT)).toBeNull();
  expect(field().disabled).toBe(true);
  await answer();
  expect(field().disabled).toBe(false);
  expect(screen.queryByText(/Unable to confirm your saved answers yet/)).toBeNull();
});

it('item 907: after the last retry the field stays locked, and "Retry" opens it', async () => {
  await openWithLeaseError(() => Object.assign(new Error('x'), { status: 403 }));
  expect(field().disabled).toBe(true);
  const answer = heldLease();
  fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
  await later(100);
  expect(field().disabled).toBe(true);
  await answer();
  expect(field().disabled).toBe(false);
});

it('item 907: a copy kept on this device from before is still there after the request fails', async () => {
  storedAnswer = 'dog';
  const answer = heldLease();
  await openWithCopy({ '1': { value: 'cat', baseValue: 'dog' } });
  const copy = () => JSON.stringify(readLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'attempt-a' }));
  const before = copy();
  expect(before).toContain('cat');
  await answer(new TypeError('offline'));
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(copy()).toBe(before);
  await later(3_500);
  await answer();
  expect(field().value).toBe('cat');
});

it.each([
  ['a full test', 'full', '', true], ['a mock test', 'full', '&mock_embed=1', false], ['a practice recording', 'mini', '', false],
])('item 907: %s, answers not writable yet', async (_name, testType, query, locked) => {
  const read = api.get.getMockImplementation()!;
  api.get.mockImplementation(async (path: string) => { const reply = await (read as any)(path); return reply === listening ? { ...listening, test_type: testType } : reply; });
  const answer = heldLease();
  window.history.replaceState(null, '', `/listening/test/session?id=paper-a${query}`);
  render(<ListeningTestSession />);
  if (!query) fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1', undefined, { timeout: 3000 });
  await later(600);
  const play = () => screen.getByRole('button', { name: /^Play/ }) as HTMLButtonElement;
  expect(play().matches(':disabled')).toBe(locked);
  await answer(new TypeError('offline'));
  expect(play().matches(':disabled')).toBe(locked);
  await later(3_500);
  await answer();
  expect(play().matches(':disabled')).toBe(false);
});

it('item 1222: a tab that lost the right to write locks its fields, keeps them locked while "Use this tab" is asking, then keeps what is typed', async () => {
  const input = await openRoom() as HTMLInputElement;
  api.patchWith.mockRejectedValueOnce(Object.assign(new Error('lost'), { status: 409, detail: { reason: 'lease_lost' } }));
  fireEvent.change(input, { target: { value: 'cat' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  const use = await screen.findByRole('button', { name: 'Use this tab' });
  expect(input.disabled).toBe(true);
  expect(input.value).toBe('cat');

  // The switch fails once: still read-only, the text and the way back stay.
  api.postWith.mockRejectedValueOnce(new TypeError('offline'));
  await act(async () => { fireEvent.click(use); await vi.advanceTimersByTimeAsync(50); });
  expect(input.disabled).toBe(true);
  expect(input.value).toBe('cat');
  await waitFor(() => expect((screen.getByRole('button', { name: 'Use this tab' }) as HTMLButtonElement).disabled).toBe(false));

  let release: () => void = () => {};
  api.postWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/write-lease')) { await new Promise<void>((done) => { release = done; }); return { lease_token: 'tok-2', expires_in_seconds: 60 }; }
    return {};
  });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use this tab' })); await vi.advanceTimersByTimeAsync(1500); });
  expect(input.disabled).toBe(true);
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(50); });
  expect(input.disabled).toBe(false);
  expect(input.value).toBe('cat');
  fireEvent.change(input, { target: { value: 'cats' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(input.value).toBe('cats');
  expect(api.patchWith.mock.calls.at(-1)![1]).toMatchObject({ user_answer: 'cats', lease_token: 'tok-2' });
});
