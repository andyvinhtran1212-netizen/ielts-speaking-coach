// Real useLearnerV2 + sharedAuthMe + api.js; only the auth session is faked.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';
const auth = vi.hoisted(() => ({ status: 'signed-in' as string, id: null as string | null }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: auth.id ? { id: auth.id, email: 'a@example.test' } : null }),
}));

import { LatchedLearnerTree, LEARNER_TREE_WAIT_MS } from '@/components/learner/latched-learner-tree';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const starts = vi.fn();

/** Stands for a page with an exercise: one attempt per mount, a typed answer. */
function Exercise({ tree }: { tree: 'v2' | 'classic' }) {
  const [text, setText] = useState('');
  useEffect(() => { starts(tree); }, [tree]);
  return <input aria-label={tree} value={text} onChange={(event) => setText(event.target.value)} />;
}

const page = () => <LatchedLearnerTree v2={<Exercise tree="v2" />} classic={<Exercise tree="classic" />} />;
const type = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const typed = (name: string) => (screen.getByLabelText(name) as HTMLInputElement).value;
const profile = (id: string, on: boolean) => new Response(
  JSON.stringify({
    id, email: 'a@example.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
    onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
    vocab_bank_enabled: false, d1_enabled: true, d3_enabled: false, flashcard_enabled: false, vocab_curated_enabled: false,
    learner_v2_enabled: on,
  }),
  { status: 200, headers: { 'content-type': 'application/json' } },
);

function signIn(id: string | null, status = id ? 'signed-in' : 'signed-out') {
  auth.id = id;
  auth.status = status;
  setAuthMeAccount(id);
}

let answer: (response: Response) => void;
let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(async () => { await import('@/public/js/api.js'); });

beforeEach(() => {
  starts.mockClear();
  delete (window as any).__averAuthMeSingleFlight;
  (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
  (window as any).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: `tok-${auth.id}`, user: { id: auth.id } } } }) },
  });
  fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/listening/dictation');
  signIn(A);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).__averAuthMeSingleFlight;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).getSupabase;
});

async function pendingPage() {
  const view = render(page());
  expect(screen.getByTestId('learner-tree-pending')).toBeTruthy();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(starts).not.toHaveBeenCalled();
  return view;
}

describe('LatchedLearnerTree', () => {
  it('mounts no exercise until the profile answers, then v2 once, and keeps the typed text', async () => {
    const view = await pendingPage();
    await act(async () => { answer(profile(A, true)); });
    await screen.findByLabelText('v2');
    type('v2', 'monday');
    // The shared profile is dropped (refresh, abort): state goes back to pending.
    act(() => { setAuthMeAccount(null); setAuthMeAccount(A); });
    view.rerender(page());
    expect(typed('v2')).toBe('monday');
    expect(starts.mock.calls).toEqual([['v2']]);
  });

  it('keeps the old tree and its text when the profile answers v2 after the wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(page());
    await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS - 1); });
    expect(starts).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    type('classic', 'tuesday');
    // Someone else on the page (the chrome) gets the late profile.
    const { sharedAuthMe } = await import('@/lib/auth/auth-me-single-flight.mjs');
    await act(async () => { await sharedAuthMe('tok-late', async () => profile(A, true)); });
    expect(typed('classic')).toBe('tuesday');
    expect(starts.mock.calls).toEqual([['classic']]);
  });

  it('?view=all opens the old tree at once and a later v2 profile does not swap it', async () => {
    window.history.replaceState(null, '', '/listening/dictation?view=all');
    render(page());
    type('classic', 'wednesday');
    const { sharedAuthMe } = await import('@/lib/auth/auth-me-single-flight.mjs');
    await act(async () => { await sharedAuthMe('tok-late', async () => profile(A, true)); });
    act(() => {
      window.history.replaceState(null, '', '/listening/dictation');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(typed('classic')).toBe('wednesday');
    expect(starts.mock.calls).toEqual([['classic']]);
  });

  const openAt = (url: string) => {
    window.history.replaceState(null, '', url);
    render(<LatchedLearnerTree handles={['session_id']} v2={<Exercise tree="v2" />} classic={<Exercise tree="classic" />} />);
  };

  it.each(['session_id', 'essay_id', 'assignment_id'])('a link with %s opens the old tree by default', async (param) => {
    window.history.replaceState(null, '', `/speaking/result?${param}=s-1`);
    render(page());
    const { sharedAuthMe } = await import('@/lib/auth/auth-me-single-flight.mjs');
    await act(async () => { await sharedAuthMe('tok-v2', async () => profile(A, true)); });
    expect(starts.mock.calls).toEqual([['classic']]);
  });

  it.each([[true, 'v2'], [false, 'classic']])('a page that handles session_id follows the flag (%s) and keeps the work', async (on, tree) => {
    openAt('/speaking/result?session_id=s-1');
    expect(screen.getByTestId('learner-tree-pending')).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => { answer(profile(A, on)); });
    await screen.findByLabelText(tree);
    type(tree, 'friday');
    act(() => {
      window.history.replaceState(null, '', '/speaking/result?session_id=s-2&essay_id=e-1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(typed(tree)).toBe('friday');
    expect(starts.mock.calls).toEqual([[tree]]);
  });

  it.each(['view=all', 'essay_id=e-1', 'tab=essays'])('a page that handles only session_id still opens the old tree on %s', (extra) => {
    openAt(`/speaking/result?session_id=s-1&${extra}`);
    expect(screen.getByLabelText('classic')).toBeTruthy();
  });

  it('a session lost and restored for the same account keeps the tree and the text', async () => {
    const view = await pendingPage();
    await act(async () => { answer(profile(A, true)); });
    await screen.findByLabelText('v2');
    type('v2', 'thursday');
    for (const status of ['signed-out', 'initial-loading']) {
      act(() => signIn(null, status));
      view.rerender(page());
      expect(typed('v2')).toBe('thursday');
    }
    act(() => signIn(A));
    view.rerender(page());
    expect(typed('v2')).toBe('thursday');
    expect(starts.mock.calls).toEqual([['v2']]);
  });

  it('another account decides again and never sees the previous text', async () => {
    const view = await pendingPage();
    await act(async () => { answer(profile(A, true)); });
    await screen.findByLabelText('v2');
    type('v2', 'private to A');
    act(() => signIn(B));
    view.rerender(page());
    expect(screen.getByTestId('learner-tree-pending')).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => { answer(profile(B, true)); });
    expect(((await screen.findByLabelText('v2')) as HTMLInputElement).value).toBe('');
    expect(starts).toHaveBeenCalledTimes(2);
  });

  it('switching between two accounts whose profile is already known still remounts', async () => {
    const { sharedAuthMe } = await import('@/lib/auth/auth-me-single-flight.mjs');
    await sharedAuthMe('tok-a', async () => profile(A, true));
    const view = render(page());
    type('v2', 'private to A');
    // B's profile is there before the page hears about B: no pending step in between.
    await act(async () => {
      setAuthMeAccount(B);
      await sharedAuthMe('tok-b', async () => profile(B, true));
    });
    expect(typed('v2')).toBe('private to A');
    auth.id = B;
    view.rerender(page());
    expect(typed('v2')).toBe('');
  });

  const refuse = (status: number) => new Response(JSON.stringify({ detail: 'refused' }), { status });
  const session = (token: string, id: string) => {
    (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: token, user: { id } } } }) } });
  };

  it.each([401, 403])('a %i asks once more, tells the learner once, and keeps the loading state after the wait', async (status) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const expired = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener('aver:session-expired', expired);
    render(page());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { answer(refuse(status)); await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(expired).not.toHaveBeenCalled();
    await act(async () => { answer(refuse(status)); await vi.advanceTimersByTimeAsync(LEARNER_TREE_WAIT_MS * 2); });
    window.removeEventListener('aver:session-expired', expired);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(expired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(screen.getByTestId('learner-tree-pending')).toBeTruthy();
    expect(starts).not.toHaveBeenCalled();
  });

  it('a 401 for a token refreshed meanwhile is asked again with the new token, without a notice', async () => {
    const expired = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener('aver:session-expired', expired);
    session('tok-old', A);
    await pendingPage();
    session('tok-new', A);
    await act(async () => { answer(refuse(401)); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => { answer(profile(A, true)); });
    await screen.findByLabelText('v2');
    window.removeEventListener('aver:session-expired', expired);
    // The profile is filed under the new token, so the page reuses it.
    const { sharedAuthMe } = await import('@/lib/auth/auth-me-single-flight.mjs');
    const again = vi.fn();
    expect((await sharedAuthMe('tok-new', again)).payload.id).toBe(A);
    expect(again).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(expired).not.toHaveBeenCalled();
    expect(starts.mock.calls).toEqual([['v2']]);
  });

  it('a 401 that arrives after another account signed in is not asked again for the old one', async () => {
    session('tok-a', A);
    await pendingPage();
    session('tok-b', B);
    await act(async () => { answer(refuse(401)); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('learner-tree-pending')).toBeTruthy();
  });

  it('a short profile stays shared, so the page does not ask for it again', async () => {
    await pendingPage();
    await act(async () => { answer(new Response(JSON.stringify({ id: A, d1_enabled: true }), { status: 200, headers: { 'content-type': 'application/json' } })); });
    await screen.findByLabelText('classic');
    const { sharedAuthMe } = await import('@/lib/auth/auth-me-single-flight.mjs');
    const again = vi.fn();
    expect((await sharedAuthMe(`tok-${A}`, again)).payload.d1_enabled).toBe(true);
    expect(again).not.toHaveBeenCalled();
  });

  it.each([
    ['server error', () => new Response('{}', { status: 503 })],
    ['a profile of another account', () => profile(B, true)],
    ['a malformed profile', () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })],
  ])('falls back to the old tree on %s', async (_name, response) => {
    await pendingPage();
    await act(async () => { answer(response()); });
    await screen.findByLabelText('classic');
    expect(starts.mock.calls).toEqual([['classic']]);
  });

  it('a signed-out visitor gets the old tree without a request', () => {
    signIn(null);
    render(page());
    expect(screen.getByLabelText('classic')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
