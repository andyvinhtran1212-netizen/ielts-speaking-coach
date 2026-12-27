// Item 1152 (D-1509): Back shows the page the browser kept. Driven through the
// REAL supabase-js client, so a version that opens its channel elsewhere (or
// later) turns these red. Only the browser's own parts are faked.
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const KEY = 'sb-proj-auth-token';
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '');
const session = (id: string) => ({
  access_token: `${part({ alg: 'none' })}.${part({ sub: id, exp: inAnHour() })}.c2ln`,
  refresh_token: 'r', expires_in: 3600, expires_at: inAnHour(), token_type: 'bearer', user: { id, aud: 'authenticated' },
});
const store = (id: string | null) => (id ? localStorage.setItem(KEY, JSON.stringify(session(id))) : localStorage.removeItem(KEY));

/** Channels of this page, and `fromOtherTab` to every one still open. */
class FakeChannel extends EventTarget {
  static all: FakeChannel[] = [];
  static open = () => FakeChannel.all.filter((channel) => !channel.closed);
  closed = false;
  posted: unknown[] = [];
  constructor(readonly name: string) { super(); FakeChannel.all.push(this); }
  postMessage(message: unknown) {
    if (this.closed) throw new DOMException('Channel is closed', 'InvalidStateError');
    this.posted.push(message);
  }
  close() { this.closed = true; }
}
const fromOtherTab = (event: string, next: unknown) => FakeChannel.open()
  .forEach((channel) => channel.dispatchEvent(new MessageEvent('message', { data: { event, session: next } })));

const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const leave = () => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
const comeBack = (persisted = true) => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted }));
const hidden = () => document.documentElement.style.visibility === 'hidden';

let reload: ReturnType<typeof vi.fn>;
let hiddenAtReload: boolean | null;
let clients: SupabaseClient[];

beforeEach(() => {
  FakeChannel.all = [];
  clients = [];
  hiddenAtReload = null;
  localStorage.clear();
  reload = vi.fn(() => { hiddenAtReload = hidden(); });
  vi.stubGlobal('location', { href: 'http://localhost/home', protocol: 'http:', reload });
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    // `/user` answers for the token it was sent.
    const token = new Headers(init?.headers).get('Authorization')?.split('.')[1];
    return Response.json({ id: token ? JSON.parse(atob(token)).sub : null, aud: 'authenticated' });
  }));
  delete (window as any).__AVER_SUPABASE_CLIENT__;
  (window as any).__AVER_RUNTIME_CONFIG__ = { supabaseUrl: 'https://proj.supabase.co', supabaseAnonKey: 'anon-key' };
  vi.resetModules();
});

afterEach(async () => {
  cleanup();
  // dispose() closes the channel, which also takes its page listeners off.
  for (const client of clients) await (client.auth as any).dispose();
  document.documentElement.style.visibility = '';
  vi.unstubAllGlobals();
});

/** A page as `account`; `asks`: it uses useTabRefresh, like Today. */
async function page(account: string | null, asks = true) {
  store(account);
  const { getBrowserSupabase } = await import('@/lib/supabase-browser');
  const { useTabRefresh } = await import('@/lib/use-tab-refresh');
  const client = getBrowserSupabase('https://fallback.invalid', 'fallback');
  clients.push(client);
  await client.auth.initialize();
  const heard: string[] = [];
  client.auth.onAuthStateChange((event, next) => { heard.push(`${event}:${next?.user?.id ?? '-'}`); });
  await settle();
  heard.length = 0;
  const hook = asks ? renderHook(() => { useTabRefresh('one', () => {}); useTabRefresh('two', () => {}); }) : null;
  return { client, heard, leavePage: () => hook?.unmount() };
}

it('the real client opens its one channel through the pausable one, and the global is put back', async () => {
  await page('A');
  expect(FakeChannel.all.map((channel) => channel.name)).toEqual([KEY]);
  expect(globalThis.BroadcastChannel).toBe(FakeChannel);
  leave();
  expect(FakeChannel.open()).toHaveLength(0);
});

it('same account: the channel opens again and other tabs are heard, once each', async () => {
  const { heard, client } = await page('A');
  leave();
  comeBack();
  expect(FakeChannel.open()).toHaveLength(1);
  expect(reload).not.toHaveBeenCalled();
  expect(hidden()).toBe(false);
  fromOtherTab('SIGNED_OUT', null);
  await settle();
  expect(heard).toEqual(['SIGNED_OUT:-']);
  await client.auth.signOut({ scope: 'local' });
  expect(FakeChannel.open()[0].posted).toContainEqual({ event: 'SIGNED_OUT', session: null });
});

it('a theme picked on the next page is on this one after Back', async () => {
  await page('A');
  document.documentElement.setAttribute('data-theme', 'light');
  leave();
  localStorage.setItem('av-theme', 'dark');
  comeBack();
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  document.documentElement.removeAttribute('data-theme');
});

it('a page that does not ask keeps its channel, so the browser drops it as before', async () => {
  await page('A', false);
  leave();
  expect(FakeChannel.open()).toHaveLength(1);
  comeBack();
  expect(FakeChannel.all).toHaveLength(1);
  expect(reload).not.toHaveBeenCalled();
});

it('a page stops asking once every place that asked is gone', async () => {
  const { leavePage } = await page('A');
  leavePage();
  leave();
  expect(FakeChannel.open()).toHaveLength(1);
});

it.each([['another account', 'B'], ['nobody', null]])('%s on return: hides the page, then reloads', async (_, next) => {
  await page('A');
  leave();
  store(next);
  comeBack();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(hiddenAtReload).toBe(true);
  expect(FakeChannel.open()).toHaveLength(0);
});

it('signed out on the page itself, then away and back: reloads', async () => {
  const { client, leavePage } = await page('A');
  await client.auth.signOut({ scope: 'local' });
  leavePage(); // AuthProvider takes the page down on sign-out
  expect(localStorage.getItem(KEY)).toBeNull();
  leave();
  comeBack();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(hiddenAtReload).toBe(true);
});

it('the first account that signs in later is the one compared', async () => {
  const { client } = await page(null);
  expect((await client.auth.setSession(session('A'))).error).toBeNull();
  leave();
  store('A');
  comeBack();
  expect(reload).not.toHaveBeenCalled();
  leave();
  store('B');
  comeBack();
  expect(reload).toHaveBeenCalledTimes(1);
});

it.each([
  ['heard from another tab', async () => { fromOtherTab('SIGNED_IN', session('B')); }],
  ['signed in on the page', async (client: SupabaseClient) => { expect((await client.auth.setSession(session('B'))).error).toBeNull(); }],
])('A, then B on the page (%s), then A again elsewhere: reloads, as the page still shows B', async (_, change) => {
  const { client, heard } = await page('A');
  store('B');
  await change(client);
  await settle();
  expect(heard).toContain('SIGNED_IN:B');
  leave();
  store('A');
  comeBack();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(hiddenAtReload).toBe(true);
});

it('a page that has held two accounts is never kept, even for the last one', async () => {
  await page('A');
  store('B');
  fromOtherTab('SIGNED_IN', session('B'));
  leave();
  comeBack();
  expect(reload).toHaveBeenCalledTimes(1);
});

it('nobody before and after: kept', async () => {
  await page(null);
  leave();
  comeBack();
  expect(reload).not.toHaveBeenCalled();
  expect(FakeChannel.open()).toHaveLength(1);
});

it('an ordinary load is not a return', async () => {
  await page('A');
  store('B');
  comeBack(false);
  expect(reload).not.toHaveBeenCalled();
});

it('a closed channel never opens again', async () => {
  const { client } = await page('A');
  await (client.auth as any).dispose();
  leave();
  comeBack();
  expect(FakeChannel.all).toHaveLength(1);
  expect(FakeChannel.open()).toHaveLength(0);
});

it('without BroadcastChannel the client is built as before', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  const { client } = await page('A');
  expect((await client.auth.getSession()).data.session?.user.id).toBe('A');
  leave();
  comeBack();
  expect(reload).not.toHaveBeenCalled();
});

it('puts the global back when building the client throws', async () => {
  const { withPausableChannel } = await import('@/lib/back-cache-channel');
  expect(() => withPausableChannel(() => { throw new Error('bad url'); })).toThrow('bad url');
  expect(globalThis.BroadcastChannel).toBe(FakeChannel);
});
