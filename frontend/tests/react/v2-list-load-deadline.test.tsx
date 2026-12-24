// The learner pages that read through shared behaviour hooks: an API that never
// answers ends in an error with a retry, a slow answer still counts, and the
// retry brings the page back.
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
const mocks = vi.hoisted(() => ({
  auth: { status: 'signed-in', user: { id: 'a', email: 'a@x.test' }, signOut: async () => {} },
  search: new URLSearchParams(),
  router: { push: () => {}, replace: () => {} },
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => mocks.search, useRouter: () => mocks.router, usePathname: () => '/' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/components/learner/learner-frame', () => ({ useLearnerMe: () => ({ status: 'ready', me: { id: 'a', role: 'user' } }) }));

import { useListeningSkills } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { useProgrammeLibrary } from '@/app/(authed-listening)/listening/programme-library';
import { useReadingMiniTests } from '@/app/(authed-reading)/reading/mini-test/reading-mini-test-behavior';
import { useReadingSkill } from '@/app/(authed-reading)/reading/skill/reading-skill-behavior';
import { useReadingTests } from '@/app/(authed-reading)/reading/test/reading-test-behavior';
import { useReadingVocab } from '@/app/(authed-reading)/reading/vocab/reading-vocab-behavior';
import { AccountPage } from '@/app/(authed-v2-account)/account/account-page';
import { OrdersPage } from '@/app/(authed-v2-orders)/account/orders/orders-page';
import { PracticeHubPage } from '@/app/(authed-v2-practice-hub)/practice/practice-hub';
import { useVocabularyHub } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '@/lib/request-with-timeout.mjs';
import { useListeningSource } from '@/lib/use-listening-source';

const hang = () => new Promise<never>(() => {});
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let reply: (path: string) => Promise<unknown>;
let calls: string[];

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  reply = hang;
  const getWith = (path: string) => { calls.push(path); return reply(path); };
  Object.assign(window, { api: { get: getWith, getWith } });
});
afterEach(() => {
  cleanup(); vi.useRealTimers();
  delete (window as { api?: unknown }).api;
  delete (window as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
});

const LISTS: Array<[string, () => { state: { status: string }; retry: () => void }]> = [
  ['Reading full test', () => useReadingTests('a')],
  ['Reading mini test', () => useReadingMiniTests('a')],
  ['Reading skill', () => useReadingSkill('a')],
  ['Reading vocab', () => useReadingVocab('a')],
  ['Listening skills', () => useListeningSkills('a')],
  ['Listening programme', () => useProgrammeLibrary({ programmeId: 'p', showIeltsModes: true, accountKey: 'a' })],
  ['Listening 80 days', () => useListeningSource('/api/listening/source-collections/80-days')],
];

it.each(LISTS)('%s: a read that hangs ends in an error, and retry loads the list', async (_name, useList) => {
  const { result } = renderHook(useList);
  await pass(DEFAULT_REQUEST_TIMEOUT_MS - 1_000);
  expect(result.current.state.status).toBe('loading');
  await pass(2_000);
  expect(result.current.state.status).toBe('error');
  reply = async () => ({ items: [] });
  act(() => result.current.retry());
  await pass(0);
  expect(result.current.state.status).toBe('ready');
});

it.each(LISTS)('%s: an answer after 10 seconds is still shown', async (_name, useList) => {
  reply = () => new Promise((resolve) => { setTimeout(() => resolve({ items: [] }), 10_000); });
  const { result } = renderHook(useList);
  await pass(11_000);
  expect(result.current.state.status).toBe('ready');
});

it('Reading history and Listening counts also stop waiting', async () => {
  const reading = renderHook(() => useReadingTests('a'));
  const listening = renderHook(() => useProgrammeLibrary({ programmeId: 'p', showIeltsModes: true, accountKey: 'a' }));
  await pass(DEFAULT_REQUEST_TIMEOUT_MS + 1_000);
  expect(reading.result.current.historyFailed).toBe(true);
  expect(listening.result.current.overview.status).toBe('error');
});

it('Vocabulary hub: the personal blocks stop waiting', async () => {
  const { result } = renderHook(() => useVocabularyHub());
  await pass(DEFAULT_REQUEST_TIMEOUT_MS + 1_000);
  expect(result.current.statsError).toBe(true);
  expect(result.current.dueStatus).toBe('error');
  expect(result.current.weakVocab.status).toBe('error');
});

const retryButtons = () => screen.queryAllByRole('button', { name: /Thử (tải )?lại/ });

it.each([
  ['Đơn hàng', <OrdersPage key="p" />],
  ['Luyện tập', <PracticeHubPage key="p" accountId="a" />],
])('%s: a read that hangs ends in an error with a retry button', async (_name, page) => {
  render(page);
  await pass(DEFAULT_REQUEST_TIMEOUT_MS - 1_000);
  expect(retryButtons()).toHaveLength(0);
  await pass(2_000);
  expect(retryButtons().length).toBeGreaterThan(0);
  const before = calls.length;
  fireEvent.click(retryButtons()[0]);
  await pass(0);
  expect(calls.length).toBeGreaterThan(before);
});

it('Tài khoản: a server that never answers ends in the page error after one deadline', async () => {
  render(<AccountPage />);
  await pass(DEFAULT_REQUEST_TIMEOUT_MS + 1_000);
  expect(screen.getByText('Chưa tải được trang Tài khoản')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
});

it('Tài khoản: when only the courses hang, the page opens after one deadline without waiting for the classes too', async () => {
  reply = async (path) => (path === '/api/account/deletion-request' ? { status: 'none', requested_at: null, erase_after: null } : hang());
  render(<AccountPage />);
  await pass(DEFAULT_REQUEST_TIMEOUT_MS + 1_000);
  expect(screen.getByText('Chưa tải được thông tin khoá.')).toBeTruthy();
  expect(calls.some((path) => path.startsWith('/api/class/me'))).toBe(false);
});
