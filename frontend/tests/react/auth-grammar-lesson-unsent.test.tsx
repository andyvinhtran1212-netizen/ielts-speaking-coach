// Mục 481 (D-561): unsent grammar-lesson answers go away on sign-out or an
// account change from ANY page. Only the AuthProvider is mounted here, never
// the lesson, so nothing but the provider can do the clearing.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';
import { unsentGrammarKey } from '@/lib/grammar-lesson-unsent.mjs';

type Session = { user: { id: string; email: null } } | null;
const session = (id: string): Session => ({ user: { id, email: null } });
const SESSION_KEY = 'sb-example-auth-token';
let current: Session;
let notify: (event: string, next: Session) => void;
let signOut: () => Promise<void> = async () => {};

function View() {
  const auth = useAuth();
  signOut = auth.signOut;
  return <span>{auth.status}:{auth.user?.id || ''}</span>;
}
const mount = () => render(<AuthProvider><View /></AuthProvider>);
const leave = (account: string, item: string) => {
  sessionStorage.setItem(unsentGrammarKey(account, item), JSON.stringify({ drafts: { w1: 'Private' }, choices: {} }));
};
const drafts = () => Object.keys(sessionStorage).filter((key) => key.startsWith(unsentGrammarKey('', '').slice(0, -1))).sort();

beforeEach(() => {
  sessionStorage.clear(); localStorage.clear();
  localStorage.setItem(SESSION_KEY, '{}');
  current = session('A');
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({ auth: {
    getSession: async () => ({ data: { session: current } }),
    signOut: async () => { localStorage.removeItem(SESSION_KEY); return { error: null }; },
    onAuthStateChange: (fn: typeof notify) => { notify = fn; return { data: { subscription: { unsubscribe() {} } } }; },
  } }) });
});
afterEach(() => { cleanup(); vi.useRealTimers(); sessionStorage.clear(); localStorage.clear(); });

it.each([
  ['the menu', () => { localStorage.removeItem(SESSION_KEY); act(() => { document.dispatchEvent(new CustomEvent('av-chrome-signed-out', { bubbles: true })); }); }],
  ['signOut()', async () => { await act(async () => { await signOut(); }); }],
  ['another tab, a duplicated one included', () => { localStorage.removeItem(SESSION_KEY); act(() => notify('SIGNED_OUT', null)); }],
])('signing out from %s removes the drafts of every lesson and nothing else', async (_from, leaveAccount) => {
  mount();
  await screen.findByText('signed-in:A');
  leave('A', 'item-1'); leave('A', 'item-2');
  sessionStorage.setItem('unrelated', 'keep');
  await leaveAccount();
  expect(drafts()).toEqual([]);
  expect(sessionStorage.getItem('unrelated')).toBe('keep');
});

it('a tab that missed the sign-out clears its copy on the next page, signed out or as someone else', async () => {
  leave('A', 'item-1'); leave('A', 'item-2');
  current = null; localStorage.removeItem(SESSION_KEY);
  mount();
  await screen.findByText('signed-out:');
  expect(drafts()).toEqual([]);
  cleanup();

  leave('A', 'item-1'); leave('AB', 'item-1'); leave('B', 'item-1');
  current = session('B');
  mount();
  await screen.findByText('signed-in:B');
  expect(drafts()).toEqual([unsentGrammarKey('B', 'item-1')]);
});

it('a reload or a token refresh of the same account keeps its drafts', async () => {
  leave('A', 'item-1'); leave('A', 'item-2');
  mount();
  await screen.findByText('signed-in:A');
  act(() => notify('TOKEN_REFRESHED', session('A')));
  expect(drafts()).toHaveLength(2);
});

it('a session that cannot be read, but is still on the device, keeps the drafts', async () => {
  leave('A', 'item-1');
  current = null; // expired token, offline: getSession answers null and keeps the stored session
  mount();
  await screen.findByText('signed-out:');
  expect(drafts()).toHaveLength(1);
  cleanup();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => null }); // auth library never arrives
  mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_200); });
  expect(screen.getByText('signed-out:')).toBeTruthy();
  expect(drafts()).toHaveLength(1);
});

// Mục 612 (D-724): the writing itself is kept in localStorage.
const keep = (account: string) => localStorage.setItem(`av-grammar-lesson-draft:${account}:item-1:w1`, JSON.stringify({ text: 'Private', at: Date.now() }));
const kept = () => Object.keys(localStorage).filter((key) => key.startsWith('av-grammar-lesson-draft:')).sort();

it('another account signing in removes the writing of everyone else and keeps its own', async () => {
  mount();
  await screen.findByText('signed-in:A');
  keep('A'); keep('AB'); keep('B');
  act(() => notify('SIGNED_IN', session('B')));
  await screen.findByText('signed-in:B');
  expect(kept()).toEqual(['av-grammar-lesson-draft:B:item-1:w1']);
});

it('a session that merely ends keeps the writing for its owner; signOut() removes it', async () => {
  mount();
  await screen.findByText('signed-in:A');
  keep('A');
  localStorage.removeItem(SESSION_KEY);
  act(() => notify('SIGNED_OUT', null));
  await screen.findByText('signed-out:');
  expect(kept()).toHaveLength(1);
  act(() => notify('SIGNED_IN', session('A')));
  await screen.findByText('signed-in:A');
  expect(kept()).toHaveLength(1);
  await act(async () => { await signOut(); });
  expect(kept()).toEqual([]);
});
