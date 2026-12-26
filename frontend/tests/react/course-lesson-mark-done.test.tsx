// LESSON-DONE-AND-REWATCH-1 (item 578, D-683): the "Đánh dấu đã đọc" / "Đánh dấu đã học xong"
// buttons really save. A lost connection is retried until it goes through; an answer that
// cannot become a success unlocks the button; leaving sends one last write; a write never
// goes out for another account.
import { Activity } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LessonPage from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

type Body = { completed?: boolean; opened?: boolean; video_position_seconds?: number };
type Options = { keepalive?: boolean; signal?: AbortSignal; assertSessionOwner?: (owner: string | null) => void } | undefined;

const WAITING = 'Chưa lưu được. Bạn cứ học tiếp, hệ thống tự lưu lại khi có mạng.';
const STALE = 'Bài này vừa được cập nhật. Bạn tải lại trang để học tiếp.';
const FAILED = 'Chưa lưu được. Bạn bấm nút để thử lại.';
const TOP_NOTICE = 'Chưa lưu được tiến độ.';

const OUTLINE = { course: { code: 'C1', title: 'Grammar nền tảng', access: { expires_at: null, can_renew: false } }, coming_soon: false, stages: [] };
const READING = {
  lesson_id: 'l2', lesson_code: 'B02', title: 'Thì quá khứ', stage: { stage_no: 2, title: 'Câu đơn' }, body_md: 'Đoạn một.\n',
  video: null, practice: null, progress: { video_position_seconds: 0, completed: false },
  prev: null, next: { lesson_code: 'B03', title: 'Thì tương lai' },
};
const UNTIMED_VIDEO = { ...READING, video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: null, available: true } };
const CLOSED_VIDEO = { ...READING, video: { source: 'private_host', ref: null, seconds: 60, available: false } };

const httpError = (status: number, code: string | null = null) =>
  Object.assign(new Error(`HTTP ${status}`), { status, code, detail: code ? { error_code: code } : null });
const offline = () => new TypeError('Failed to fetch');
const answer = (completed: boolean) => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed });

let lessons: Record<string, unknown>;
let onMark: (call: number, options: Options) => unknown;
let onPosition: () => unknown;
let sessionOwner: string | null;
let marks: Options[];
let writes: Body[];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  setAuthMeAccount('u1');
  sessionOwner = 'u1';
  lessons = { B02: READING };
  marks = [];
  writes = [];
  onMark = () => answer(true);
  onPosition = () => answer(false);
  const patchWith = async (_path: string, body: Body, _headers?: unknown, options?: Options) => {
    // As the real transport does: the owner of the session snapshot is checked before anything is sent.
    options?.assertSessionOwner?.(sessionOwner);
    writes.push(body);
    if (body.completed) { marks.push(options); return onMark(marks.length, options); }
    if (body.video_position_seconds !== undefined) return onPosition();
    return answer(false);
  };
  const getWith = async (path: string) => {
    if (path.endsWith('/lessons')) return OUTLINE;
    return lessons[path.split('/').at(-1) as string];
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const page = (lessonCode = 'B02') => <LessonPage key={lessonCode} accountId="u1" courseCode="C1" lessonCode={lessonCode} />;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open(lesson: unknown = READING) {
  lessons.B02 = lesson;
  const view = render(page());
  await screen.findByRole('heading', { level: 1 });
  await pass(1);
  return view;
}
const button = () => screen.getByRole('button', { name: /Đánh dấu|Đang lưu/ });
async function press() { fireEvent.click(button()); await pass(1); }
const locked = () => button().getAttribute('aria-disabled') === 'true' && button().getAttribute('aria-busy') === 'true';
const pagehide = () => act(() => { window.dispatchEvent(new Event('pagehide')); });
const pageshow = () => act(() => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
const keepalives = () => marks.filter((options) => options?.keepalive).length;

describe.each([
  ['a reading lesson', READING],
  ['a video with no recorded duration', UNTIMED_VIDEO],
  ['a video that is not released', CLOSED_VIDEO],
])('%s', (_name, lesson) => {
  it.each([
    ['a lost connection', offline],
    ['429', () => httpError(429)],
    ['503', () => httpError(503, 'course_access_unavailable')],
  ])('%s is retried until it is saved', async (_error, error) => {
    onMark = (call) => { if (call < 3) throw error(); return answer(true); };
    await open(lesson);
    await press();
    expect(locked()).toBe(true);
    expect(screen.getByText(WAITING)).toBeTruthy();
    expect(screen.queryByText(TOP_NOTICE)).toBeNull();
    await pass(2100);
    expect(marks).toHaveLength(2);
    expect(screen.getByText(WAITING)).toBeTruthy();
    await pass(4100);
    expect(marks).toHaveLength(3);
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(screen.queryByRole('button', { name: /Đánh dấu|Đang lưu/ })).toBeNull();
    await pass(60_000);
    expect(marks).toHaveLength(3);
  });

  it('is locked and says "Đang lưu…" while the write is out; repeated presses make one chain', async () => {
    let finish: (value: unknown) => void = () => {};
    onMark = () => new Promise((resolve) => { finish = resolve; });
    await open(lesson);
    await press();
    expect(locked()).toBe(true);
    expect(button().textContent).toContain('Đang lưu…');
    expect(screen.queryByText(WAITING)).toBeNull();
    await press();
    await press();
    expect(marks).toHaveLength(1);
    await act(async () => { finish(answer(true)); });
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
  });
});

it('the pause between tries grows to 30 seconds and no further', async () => {
  onMark = () => { throw offline(); };
  await open();
  await press();
  await pass(2000 + 4000 + 8000 + 16_000 + 50);
  expect(marks).toHaveLength(5);
  await pass(30_000);
  expect(marks).toHaveLength(6);
  await pass(30_000);
  expect(marks).toHaveLength(7);
});

it('tries at once when the connection is back', async () => {
  let up = false;
  onMark = () => { if (!up) throw offline(); return answer(true); };
  await open();
  await press();
  await pass(2000 + 4000 + 8000 + 50);
  expect(marks).toHaveLength(4);
  up = true;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await pass(1);
  expect(marks).toHaveLength(5);
  expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
});

it('a write that never gets an answer is given up and tried again', async () => {
  onMark = (call, options) => (call > 1 ? answer(true) : new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  }));
  await open();
  await press();
  await pass(40_000);
  expect(marks).toHaveLength(2);
  expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
});

it('200 with `completed: false` is not done and is not sent again; the button unlocks', async () => {
  onMark = () => answer(false);
  await open();
  await press();
  expect(screen.getByText(STALE)).toBeTruthy();
  expect(screen.queryByText('Đã hoàn thành')).toBeNull();
  expect(locked()).toBe(false);
  await pass(60_000);
  expect(marks).toHaveLength(1);
});

it.each([
  ['401', () => { throw httpError(401); }],
  ['401 handled by the transport (no answer)', () => null],
  ['422', () => { throw httpError(422); }],
  ['an unreadable answer', () => { throw new SyntaxError('Unexpected token <'); }],
])('%s stops, unlocks the button and does not promise to save by itself', async (_name, reply) => {
  onMark = (call) => (call === 1 ? reply() : answer(true));
  await open();
  await press();
  expect(screen.getByText(FAILED)).toBeTruthy();
  expect(screen.queryByText(WAITING)).toBeNull();
  expect(locked()).toBe(false);
  await pass(60_000);
  expect(marks).toHaveLength(1);
  await press();
  expect(marks).toHaveLength(2);
  expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
});

it('a video position saved meanwhile does not take the message away', async () => {
  onMark = () => { throw offline(); };
  const view = await open(UNTIMED_VIDEO);
  await press();
  const frame = view.container.querySelector('iframe') as HTMLIFrameElement;
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      source: window, origin: 'https://www.youtube-nocookie.com',
      data: JSON.stringify({ event: 'infoDelivery', info: { currentTime: 30, playerState: 1 } }),
    }));
  });
  await pass(1);
  expect(writes.some((body) => body.video_position_seconds === 30)).toBe(true);
  expect(screen.getByText(WAITING)).toBeTruthy();
  expect(locked()).toBe(true);
});

it('the lesson completing by itself ends the retries', async () => {
  onMark = () => { throw offline(); };
  onPosition = () => answer(true);
  const view = await open(UNTIMED_VIDEO);
  await press();
  const frame = view.container.querySelector('iframe') as HTMLIFrameElement;
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      source: window, origin: 'https://www.youtube-nocookie.com',
      data: JSON.stringify({ event: 'infoDelivery', info: { currentTime: 30, playerState: 1 } }),
    }));
  });
  await pass(1);
  expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
  await pass(60_000);
  expect(marks).toHaveLength(1);
});

describe('another account', () => {
  it('a press on a page still open for the previous account sends nothing; it works again once that account is back', async () => {
    await open();
    // The shared owner and the session are already B's; React has not replaced A's page yet.
    setAuthMeAccount('u2');
    sessionOwner = 'u2';
    await press();
    await pass(60_000);
    pagehide();
    pageshow();
    await pass(1);
    expect(marks).toHaveLength(0);
    expect(screen.queryByText('Đã hoàn thành')).toBeNull();
    expect(screen.getByText(FAILED)).toBeTruthy();
    setAuthMeAccount('u1');
    sessionOwner = 'u1';
    await press();
    expect(marks).toHaveLength(1);
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
  });

  it('a retry is dropped when the session belongs to someone else', async () => {
    onMark = () => { throw offline(); };
    await open();
    await press();
    expect(marks).toHaveLength(1);
    sessionOwner = 'u2';
    await pass(60_000);
    expect(marks).toHaveLength(1);
    expect(locked()).toBe(false);
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it('nothing is sent on leaving once the account has changed', async () => {
    onMark = () => { throw offline(); };
    const view = await open();
    await press();
    setAuthMeAccount('u2');
    view.unmount();
    await pass(60_000);
    expect(marks).toHaveLength(1);
  });

  it('a session that cannot be read for a moment (offline) is not a change of account', async () => {
    onMark = (call) => { if (call === 1) throw offline(); return answer(true); };
    await open();
    await press();
    sessionOwner = null;
    await pass(2100);
    expect(locked()).toBe(true);
    sessionOwner = 'u1';
    await pass(4100);
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
  });
});

describe('leaving and coming back', () => {
  it('sends once with keepalive even when both `pagehide` and the unmount run', async () => {
    onMark = () => { throw offline(); };
    const view = await open();
    await press();
    pagehide();
    view.unmount();
    await pass(60_000);
    expect(keepalives()).toBe(1);
    expect(marks).toHaveLength(2);
  });

  it('sends it even while an ordinary write is still out', async () => {
    onMark = (_call, options) => (options?.keepalive ? answer(true) : new Promise(() => {}));
    const view = await open();
    await press();
    view.unmount();
    expect(keepalives()).toBe(1);
  });

  it('sends nothing on leaving when nothing is waiting', async () => {
    const view = await open();
    pagehide();
    view.unmount();
    expect(marks).toHaveLength(0);
  });

  it('hiding the tab sends nothing extra', async () => {
    onMark = () => { throw offline(); };
    await open();
    await press();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await pass(1);
    expect(marks).toHaveLength(1);
    visibility.mockRestore();
    await pass(2100);
    expect(marks).toHaveLength(2);
    expect(keepalives()).toBe(0);
  });

  it('browser Back to a kept page goes on at once; the next leave sends once more', async () => {
    onMark = () => { throw offline(); };
    await open();
    await press();
    pagehide();
    await pass(60_000);
    expect(marks).toHaveLength(2);                                   // no retry from a page that was left
    pageshow();
    await pass(1);
    expect(marks).toHaveLength(3);
    expect(locked()).toBe(true);
    pagehide();
    await pass(1);
    expect(keepalives()).toBe(2);
    onMark = () => answer(true);
    pageshow();
    await pass(1);
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
  });

  it('a last write that got through is shown as done on coming back, without another send', async () => {
    onMark = (_call, options) => { if (options?.keepalive) return answer(true); throw offline(); };
    await open();
    await press();
    pagehide();
    await pass(1);
    pageshow();
    await pass(1);
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
    expect(marks).toHaveLength(2);
  });

  it('a page Next has kept hidden goes on when it is shown again', async () => {
    const kept = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{page()}</Activity>;
    onMark = () => { throw offline(); };
    const view = render(kept('visible'));
    await screen.findByRole('heading', { level: 1 });
    await pass(1);
    await press();
    view.rerender(kept('hidden'));
    await pass(60_000);
    expect(keepalives()).toBe(1);
    expect(marks).toHaveLength(2);
    onMark = () => answer(true);
    view.rerender(kept('visible'));
    await pass(1);
    expect(marks).toHaveLength(3);
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
  });

  it('the next lesson does not show the previous one as done', async () => {
    lessons.B03 = { ...READING, lesson_id: 'l3', lesson_code: 'B03', title: 'Thì tương lai' };
    const view = await open();
    await press();
    expect(screen.getByText('Đã hoàn thành')).toBeTruthy();
    view.rerender(page('B03'));
    await screen.findByRole('heading', { name: 'Thì tương lai' });
    expect(screen.queryByText('Đã hoàn thành')).toBeNull();
    expect(locked()).toBe(false);
  });
});
