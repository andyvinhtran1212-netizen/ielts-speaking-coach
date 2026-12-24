// LESSON-DONE-AND-REWATCH-1 part 2 (item 578, D-683): a video watched to the end opens from the
// start again. With `start` at the last second YouTube goes straight to its end screen.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import LessonPage from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page';

const LESSON = {
  lesson_id: 'l2', lesson_code: 'B02', title: 'Thì quá khứ', stage: { stage_no: 2, title: 'Câu đơn' }, body_md: 'Đoạn một.\n',
  practice: null, prev: null, next: null,
};
let positions: number[];

beforeEach(() => { positions = []; vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function open(position: number, seconds: number | null) {
  const patchWith = async (_path: string, body: { video_position_seconds?: number }) => {
    if (body.video_position_seconds !== undefined) positions.push(body.video_position_seconds);
    return { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true };
  };
  const getWith = async (path: string) => (path.endsWith('/lessons')
    ? { course: { code: 'C1', title: 'Khoá' }, stages: [] }
    : { ...LESSON, video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds, available: true }, progress: { video_position_seconds: position, completed: true } });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  const view = render(<LessonPage accountId="u1" courseCode="C1" lessonCode="B02" />);
  await screen.findByRole('heading', { level: 1 });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  const frame = view.container.querySelector('iframe') as HTMLIFrameElement;
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  const player = async (time: number, state: number) => {
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: window, origin: 'https://www.youtube-nocookie.com',
        data: JSON.stringify({ event: 'infoDelivery', info: { currentTime: time, playerState: state } }),
      }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  };
  return { view, player, start: new URL(frame.src).searchParams.get('start') };
}

it.each([
  [600, 600, null],
  [595, 600, null],
  [590, 600, null],
  [589, 600, '589'],
  [300, 600, '300'],
  [0, 600, null],
  [600, null, '600'],                                                // length unknown: as before
])('saved at %s of %s seconds opens at %s', async (position, seconds, start) => {
  expect((await open(position, seconds)).start).toBe(start);
});

it.each([[600, 5], [600, -1], [300, 5]])('opening at %s and leaving without playing writes no position (player state %s)', async (position, state) => {
  const { view, player } = await open(position, 600);
  await player(0, state);
  act(() => { window.dispatchEvent(new Event('pagehide')); });
  view.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(positions).toEqual([]);
});

it('playing it again saves from the start', async () => {
  const { player } = await open(600, 600);
  await player(3, 1);
  expect(positions).toEqual([3]);
});
