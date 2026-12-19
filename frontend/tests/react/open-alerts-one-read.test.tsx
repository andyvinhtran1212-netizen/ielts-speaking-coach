// OPEN-ALERTS-ONE-READ-1 — /courses reads GET /api/me/open-alerts once per
// viewer for every "Sắp mở" card instead of once per card. Calls are counted
// at the window.api transport; nothing here reaches a backend.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CourseCatalog } from '@/app/(public-commerce)/courses/course-catalog';
import { OpenAlertListProvider, OpenAlertToggle } from '@/components/courses/open-alert-toggle';
import type { CourseItem } from '@/lib/commerce-types';
import { openAlertViewerKey } from '@/lib/open-alert-model.mjs';

import oneOpen from '../fixtures/commerce/catalog-one-open.json';

type Status = 'signed-in' | 'signed-out' | 'initial-loading';
const auth = vi.hoisted(() => ({ status: 'signed-out' as 'signed-in' | 'signed-out' | 'initial-loading', id: 'learner-a' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: auth.status === 'signed-in' ? { id: auth.id } : null }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const ALL = oneOpen.items as unknown as CourseItem[];
const OPEN_ONLY = ALL.filter((item) => item.status === 'open');
const THREE_UPCOMING = ALL.filter((item) => ['khoa-b', 'khoa-c', 'khoa-d'].includes(item.slug));
const LIST = '/api/me/open-alerts';
const SUBSCRIBE = { name: 'Báo cho tôi khi mở' };
const LIST_ERROR = 'Chưa đọc được trạng thái nhận báo của bạn. Bạn thử lại nhé.';

let listCalls: string[];
let otherCalls: string[];
let lists: Record<string, string[]>;
let failGet: unknown;
let holds: Record<string, Promise<void>>;
/** What the signed-in catalogue re-read returns (same rows as the page got). */
let catalogItems: CourseItem[];
/** Held reads keep the list as it was when the read was sent. */
let nextGetHold: Promise<void> | null;
let postHold: Promise<void> | null;

function apiError(status: number, detail: Record<string, unknown>) {
  return Object.assign(new Error(String(detail.message ?? status)), { status, detail });
}

beforeEach(() => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  listCalls = [];
  otherCalls = [];
  lists = {};
  failGet = null;
  holds = {};
  catalogItems = ALL;
  nextGetHold = null;
  postHold = null;
  auth.status = 'signed-out';
  auth.id = 'learner-a';
  Object.assign(window, { api: {
    getWith: async (path: string) => {
      const who = auth.id;
      if (path !== LIST) return { items: catalogItems };
      listCalls.push(who);
      const snapshot = [...(lists[who] ?? [])];
      const hold = nextGetHold;
      nextGetHold = null;
      if (holds[who]) await holds[who];
      if (failGet) { const e = failGet; failGet = null; throw e; }
      if (hold) await hold;
      return { slugs: snapshot };
    },
    postWith: async (path: string) => {
      otherCalls.push(`POST ${path}`);
      if (postHold) await postHold;
      lists[auth.id] = [...(lists[auth.id] ?? []), decodeURIComponent(path.split('/')[3])];
      return { ok: true };
    },
    deleteWith: async (path: string) => { otherCalls.push(`DELETE ${path}`); return { ok: true }; },
  } });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

/** Three cards under one provider, as on /courses, keyed by the current viewer. */
function Cards() {
  const status = auth.status as Status;
  return (
    <OpenAlertListProvider viewerKey={openAlertViewerKey(status, auth.id)} signedIn={status === 'signed-in'}>
      {['khoa-b', 'khoa-c', 'khoa-d'].map((slug) => (
        <section key={slug} aria-label={slug}><OpenAlertToggle slug={slug} variant="card" /></section>
      ))}
    </OpenAlertListProvider>
  );
}

function card(slug: string) {
  return within(screen.getByRole('region', { name: slug }));
}

async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

it('/courses with three "Sắp mở" cards reads the list once and every card shows its own state', async () => {
  auth.status = 'signed-in';
  lists = { 'learner-a': ['khoa-c'] };
  catalogItems = THREE_UPCOMING;
  render(<CourseCatalog initialItems={THREE_UPCOMING} />);
  expect(await screen.findByText('Đã đăng ký nhận báo')).toBeTruthy();
  await settle();
  expect(listCalls).toEqual(['learner-a']);
  expect(screen.getAllByRole('button', SUBSCRIBE)).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'Bỏ nhận' })).toHaveLength(1);
});

it('/courses with no "Sắp mở" card never reads the list', async () => {
  auth.status = 'signed-in';
  catalogItems = OPEN_ONLY;
  render(<CourseCatalog initialItems={OPEN_ONLY} />);
  await settle();
  await settle();
  expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
  expect(listCalls).toEqual([]);
});

it('guest: no read, every card is ready to take an email', async () => {
  render(<Cards />);
  await settle();
  expect(listCalls).toEqual([]);
  for (const slug of ['khoa-b', 'khoa-c', 'khoa-d']) {
    expect((card(slug).getByRole('button', SUBSCRIBE) as HTMLButtonElement).disabled).toBe(false);
  }
});

it('auth still loading: no read; once signed in, exactly one read', async () => {
  auth.status = 'initial-loading';
  const view = render(<Cards />);
  await settle();
  expect(listCalls).toEqual([]);
  auth.status = 'signed-in';
  view.rerender(<Cards />);
  await waitFor(() => expect(screen.getAllByRole('button', SUBSCRIBE).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true));
  await settle();
  expect(listCalls).toEqual(['learner-a']);
});

it('account A → B: A\'s read is cancelled, B is read once, A\'s late answer is dropped', async () => {
  auth.status = 'signed-in';
  lists = { 'learner-a': ['khoa-b', 'khoa-c', 'khoa-d'], 'learner-b': [] };
  let release!: () => void;
  holds['learner-a'] = new Promise<void>((resolve) => { release = resolve; });
  const view = render(<Cards />);
  await waitFor(() => expect(listCalls).toEqual(['learner-a']));
  auth.id = 'learner-b';
  view.rerender(<Cards />);
  await waitFor(() => expect(screen.getAllByRole('button', SUBSCRIBE).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true));
  await act(async () => { release(); });
  await settle();
  expect(screen.queryByText('Đã đăng ký nhận báo')).toBeNull();
  expect(listCalls).toEqual(['learner-a', 'learner-b']);
});

it('503 open_alerts_unavailable: one read, every card renders nothing', async () => {
  auth.status = 'signed-in';
  failGet = apiError(503, { error_code: 'open_alerts_unavailable', message: 'table missing' });
  render(<Cards />);
  await waitFor(() => {
    for (const slug of ['khoa-b', 'khoa-c', 'khoa-d']) expect(screen.getByRole('region', { name: slug }).innerHTML).toBe('');
  });
  await settle();
  expect(listCalls).toEqual(['learner-a']);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('another read error: every card says so; "Thử lại" on one card re-reads once for all', async () => {
  auth.status = 'signed-in';
  lists = { 'learner-a': ['khoa-d'] };
  failGet = new TypeError('Failed to fetch');
  render(<Cards />);
  await waitFor(() => expect(screen.getAllByText(LIST_ERROR)).toHaveLength(3));
  expect(listCalls).toEqual(['learner-a']);
  fireEvent.click(card('khoa-c').getByRole('button', { name: 'Thử lại' }));
  expect(await card('khoa-d').findByText('Đã đăng ký nhận báo')).toBeTruthy();
  await settle();
  expect(screen.queryByText(LIST_ERROR)).toBeNull();
  expect(screen.getAllByRole('button', SUBSCRIBE)).toHaveLength(2);
  expect(listCalls).toEqual(['learner-a', 'learner-a']);
});

it('subscribing on one card changes only that card', async () => {
  auth.status = 'signed-in';
  render(<Cards />);
  await waitFor(() => expect((card('khoa-b').getByRole('button', SUBSCRIBE) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(card('khoa-b').getByRole('button', SUBSCRIBE));
  expect(await card('khoa-b').findByText('Đã đăng ký nhận báo')).toBeTruthy();
  expect(card('khoa-c').getByRole('button', SUBSCRIBE)).toBeTruthy();
  expect(card('khoa-d').getByRole('button', SUBSCRIBE)).toBeTruthy();
  expect(otherCalls).toEqual(['POST /api/courses/khoa-b/open-alerts']);
  // The shared read, then this card's own re-read after its change.
  expect(listCalls).toEqual(['learner-a', 'learner-a']);
});

it('a toggle with no provider (the course page) still reads the list itself, once', async () => {
  auth.status = 'signed-in';
  lists = { 'learner-a': ['khoa-b'] };
  render(<OpenAlertToggle slug="khoa-b" variant="page" />);
  expect(await screen.findByText('Đã đăng ký nhận báo')).toBeTruthy();
  await settle();
  expect(listCalls).toEqual(['learner-a']);
});

it('a shared read sent before a card\'s confirmed change never undoes that card', async () => {
  auth.status = 'signed-in';
  lists = { 'learner-a': [] };
  render(<Cards />);
  await waitFor(() => expect((card('khoa-c').getByRole('button', SUBSCRIBE) as HTMLButtonElement).disabled).toBe(false));

  // Card B subscribes, but its re-read fails: B offers "Thử lại".
  failGet = new TypeError('Failed to fetch');
  fireEvent.click(card('khoa-b').getByRole('button', SUBSCRIBE));
  expect(await card('khoa-b').findByText(LIST_ERROR)).toBeTruthy();

  // Card A starts subscribing; the server has not committed yet.
  let commit!: () => void;
  postHold = new Promise<void>((resolve) => { commit = resolve; });
  fireEvent.click(card('khoa-c').getByRole('button', SUBSCRIBE));
  await waitFor(() => expect(otherCalls).toContain('POST /api/courses/khoa-c/open-alerts'));

  // B's "Thử lại" sends the shared read now (without A), and its answer is held.
  let releaseShared!: () => void;
  nextGetHold = new Promise<void>((resolve) => { releaseShared = resolve; });
  fireEvent.click(card('khoa-b').getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(listCalls).toHaveLength(3));

  // A's POST commits and A's own re-read confirms it.
  postHold = null;
  await act(async () => { commit(); });
  expect(await card('khoa-c').findByText('Đã đăng ký nhận báo')).toBeTruthy();

  // The old shared answer arrives last: A keeps its confirmed state.
  await act(async () => { releaseShared(); });
  await settle();
  expect(card('khoa-c').getByText('Đã đăng ký nhận báo')).toBeTruthy();
  expect(card('khoa-c').queryByRole('button', SUBSCRIBE)).toBeNull();
  expect(card('khoa-b').getByText('Đã đăng ký nhận báo')).toBeTruthy();
  expect(card('khoa-d').getByRole('button', SUBSCRIBE)).toBeTruthy();
});
