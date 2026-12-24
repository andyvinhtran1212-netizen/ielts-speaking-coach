// LESSON-FLUSH-ACCOUNT-1 (item 580, D-687): the page of learner A never writes with the session of
// learner B, whether or not the page has heard that B signed in. The real transport (api.js) runs.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import LessonPage from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const LESSON = {
  lesson_id: 'l2', lesson_code: 'B02', title: 'Thì quá khứ', stage: { stage_no: 1, title: 'Chặng 1' }, body_md: 'Đoạn một.\n',
  video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true }, practice: null,
  progress: { video_position_seconds: 0, completed: false }, prev: null, next: null,
};
type Write = { token: string; body: { opened?: boolean; video_position_seconds?: number }; keepalive: boolean };
let writes: Write[];
let session: { access_token: string; user: { id: string } };
const signIn = (id: string, token = `tok-${id}`) => { session = { access_token: token, user: { id } }; };

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  writes = [];
  signIn('a');
  setAuthMeAccount('a');
  vi.stubGlobal('__AVER_SUPABASE_CLIENT__', { auth: { getSession: async () => ({ data: { session } }) } });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (/\/progress$/.test(url)) {
      writes.push({ token: (options.headers as Record<string, string>).Authorization, body: JSON.parse(String(options.body)), keepalive: options.keepalive === true });
      return json({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false });
    }
    return json(/\/lessons$/.test(url) ? { course: { code: 'C1', title: 'Khoá' }, stages: [] } : LESSON);
  }));
  vi.resetModules();
  await import('@/public/js/api.js');
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const settle = (ms = 5) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open() {
  const view = render(<LessonPage accountId="a" courseCode="C1" lessonCode="B02" />);
  await screen.findByRole('heading', { level: 1 });
  await settle();
  const frame = view.container.querySelector('iframe') as HTMLIFrameElement;
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  return view;
}
async function player(time: number, state: number) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      source: window, origin: 'https://www.youtube-nocookie.com',
      data: JSON.stringify({ event: 'infoDelivery', info: { currentTime: time, playerState: state } }),
    }));
  });
  await settle();
}
const positions = () => writes.filter((w) => w.body.video_position_seconds !== undefined)
  .map((w) => [w.token, w.body.video_position_seconds, w.keepalive]);
const byB = () => writes.filter((w) => w.token !== 'Bearer tok-a');

it('one account: same writes as before', async () => {
  const view = await open();
  await player(30, 1);
  await player(37, 1);
  view.unmount();
  await settle();
  expect(writes.map((w) => w.body.opened ?? false)).toEqual([true, false, false]);
  expect(positions()).toEqual([['Bearer tok-a', 30, false], ['Bearer tok-a', 37, true]]);
});

it('the page is taken away after B signed in: the last position of A is not sent as B', async () => {
  const view = await open();
  await player(30, 1);
  await player(37, 1);
  signIn('b');
  setAuthMeAccount('b');
  await act(async () => { await (window as unknown as { api: { get: (path: string) => Promise<unknown> } }).api.get('/auth/check-active'); });
  view.unmount();
  await settle(60_000);
  expect(byB()).toEqual([]);
});

it('the page has not heard of B: a pause is not sent as B, and is sent when A is back', async () => {
  await open();
  await player(30, 1);
  signIn('b');
  await player(44, 2);
  await settle(60_000);
  expect(byB()).toEqual([]);
  expect(positions()).toHaveLength(1);
  signIn('a');
  await player(46, 1);
  expect(positions().at(-1)?.slice(0, 2)).toEqual(['Bearer tok-a', 46]);
});

it('`opened` waits for A too', async () => {
  signIn('b');
  await open();
  await settle(60_000);
  expect(writes).toEqual([]);
  signIn('a');
  await settle(31_000);
  expect(writes.map((w) => [w.token, w.body.opened])).toEqual([['Bearer tok-a', true]]);
});

it('a refreshed token of the same account keeps saving', async () => {
  const view = await open();
  await player(30, 1);
  signIn('a', 'tok-a-new');
  await player(44, 2);
  await player(50, 1);
  view.unmount();
  await settle();
  expect(positions().slice(1).map(([token, at]) => [token, at])).toEqual([['Bearer tok-a-new', 44], ['Bearer tok-a-new', 50]]);
});
