// COURSELESSON-0064 T19b: the lesson route and page. Cases: flag off replaces the URL
// and loads neither the lesson chunk nor the API; reading text is safe Markdown with
// a "Trong bài này" list; prev/next are real links; `opened` is sent once after draw
// and no GET writes; a lesson without a playable video offers "Đánh dấu đã đọc" and
// the server answers `completed`; 403 required / expired, 404, 503 are said in words.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LessonPage from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page';
import styles from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page.module.css';
import { LESSON_TAB_TITLE } from '@/lib/course-learner-model.mjs';
import { documentNavigation } from '@/lib/tree-replace';

const learnerMe = vi.hoisted(() => ({ current: { status: 'ready', me: { id: 'u1', learner_v2_enabled: true } } as { status: string; me: Record<string, unknown> | null } }));
vi.mock('@/components/learner/learner-frame', () => ({ useLearnerMe: () => learnerMe.current }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in' }) }));
const replace = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ replace, push: () => {} }));
const params = vi.hoisted(() => ({ value: { courseCode: 'C1', lessonCode: 'B02' } }));
vi.mock('next/navigation', () => ({ useRouter: () => router, useParams: () => params.value }));
vi.mock('@/lib/auth-wire-model.mjs', async (orig) => ({ ...(await orig<object>()), learnerV2Enabled: (me: { learner_v2_enabled?: boolean }) => me?.learner_v2_enabled === true }));

const chunkLoaded = vi.hoisted(() => vi.fn());
vi.mock('@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page', async (orig) => {
  chunkLoaded();
  return orig();
});

const BODY = '## Mở đầu\nĐoạn một.\n\n<script>window.pwned=1</script>\n\n<b onclick="x()">thô</b>\n\n### Ví dụ\nChi tiết.\n';
const LESSON = {
  lesson_id: 'l2', lesson_code: 'B02', title: 'Thì quá khứ', stage: { stage_no: 2, title: 'Câu đơn' }, body_md: BODY,
  video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true }, practice: null,
  progress: { video_position_seconds: 125, completed: false },
  prev: { lesson_code: 'B01', title: 'Thì hiện tại' }, next: { lesson_code: 'B03', title: 'Thì tương lai' },
};
const OUTLINE = { course: { code: 'C1', title: 'Grammar nền tảng', access: { expires_at: null, can_renew: false } }, coming_soon: false, stages: [] };

const httpError = (status: number, code: string | null = null, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { status, code, detail: code ? { error_code: code, ...extra } : null });

let getWith: ReturnType<typeof vi.fn>;
let patchWith: ReturnType<typeof vi.fn>;

function install(lesson: unknown = LESSON, saved: unknown = { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false }) {
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) return OUTLINE;
    if (lesson instanceof Error) throw lesson;
    return lesson;
  });
  patchWith = vi.fn(async () => saved);
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
}

beforeEach(() => { replace.mockClear(); chunkLoaded.mockClear(); params.value = { courseCode: 'C1', lessonCode: 'B02' };
  learnerMe.current = { status: 'ready', me: { id: 'u1', learner_v2_enabled: true } }; });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

const mount = () => render(<LessonPage courseCode="C1" lessonCode="B02" />);

it('draws the lesson: breadcrumb with the course name, TOC, safe Markdown, real prev/next links', async () => {
  install();
  const view = mount();
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Mở đầu', level: 2 })).toBeTruthy());
  expect(screen.getAllByText('Grammar nền tảng').length).toBeGreaterThan(0);
  expect(screen.getAllByText('Chặng 2').length).toBeGreaterThan(0);
  const toc = screen.getByRole('navigation', { name: 'Trong bài này' });
  expect(toc.querySelectorAll('a').length).toBe(2);
  const first = toc.querySelector('a') as HTMLAnchorElement;
  expect(view.container.querySelector(first.getAttribute('href') as string)?.textContent).toBe('Mở đầu');
  // raw HTML is dropped, never executed
  expect(view.container.querySelector('script')).toBeNull();
  expect(view.container.querySelector('[onclick]')).toBeNull();
  expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
  const prev = screen.getByRole('link', { name: /Bài trước/ }) as HTMLAnchorElement;
  const next = screen.getByRole('link', { name: /Bài sau/ }) as HTMLAnchorElement;
  expect(prev.getAttribute('href')).toBe('/course/learn/C1/B01');
  expect(next.getAttribute('href')).toBe('/course/learn/C1/B03');
  expect(view.container.querySelector('iframe')?.getAttribute('src')).toContain('/embed/dQw4w9WgXcQ');
});

it('sends `opened` once after the page has drawn, and the GET itself writes nothing', async () => {
  install();
  mount();
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(patchWith).toHaveBeenCalledTimes(1));
  expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true });
  await act(async () => { await Promise.resolve(); });
  expect(patchWith).toHaveBeenCalledTimes(1);
  expect(getWith.mock.calls.every(([path]) => !/progress/.test(path as string))).toBe(true);
});

const ORIGIN = 'https://www.youtube-nocookie.com';
const tick = (time: number, state: number) => JSON.stringify({ event: 'infoDelivery', info: { currentTime: time, playerState: state } });
function fromPlayer(view: { container: HTMLElement }, data: string) {
  const frame = view.container.querySelector('iframe') as HTMLIFrameElement;
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  act(() => { window.dispatchEvent(new MessageEvent('message', { source: window, origin: ORIGIN, data })); });
}
const positionCalls = () => patchWith.mock.calls.filter(([, body]) => (body as { video_position_seconds?: number }).video_position_seconds !== undefined);

it('position saves echo the epoch the server issued on open and a counter of this page session', async () => {
  install(LESSON, { video_position_seconds: 0, max_position_seconds: 0, epoch: 7, completed: false });
  const view = mount();
  await waitFor(() => expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fromPlayer(view, tick(130, 1));
  await waitFor(() => expect(positionCalls().length).toBe(1));
  expect(positionCalls()[0][1]).toEqual({ video_position_seconds: 130, position_epoch: 7, position_seq: 1 });
  fromPlayer(view, tick(95, 2));                                  // a rewind and pause is a newer write
  await waitFor(() => expect(positionCalls().length).toBe(2));
  expect(positionCalls()[1][1]).toEqual({ video_position_seconds: 95, position_epoch: 7, position_seq: 2 });
});

it('no position is sent before the server has issued the epoch; a failed open is shown and retried', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    install(LESSON, { video_position_seconds: 0, max_position_seconds: 0, epoch: 3, completed: false });
    patchWith.mockImplementationOnce(async () => { throw new Error('down'); });
    const view = mount();
    await screen.findByText('Chưa lưu được tiến độ.');
    fromPlayer(view, tick(130, 1));
    fromPlayer(view, tick(140, 2));
    await act(async () => { await Promise.resolve(); });
    expect(positionCalls()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    await waitFor(() => expect(patchWith.mock.calls.filter(([, b]) => (b as { opened?: boolean }).opened).length).toBe(2));
    // The pause at 140 that could not be saved goes out as soon as the session exists, with no new player event.
    await waitFor(() => expect(positionCalls().length).toBeGreaterThan(0));
    expect(positionCalls().at(-1)?.[1]).toMatchObject({ video_position_seconds: 140, position_epoch: 3 });
    await waitFor(() => expect(screen.queryByText('Chưa lưu được tiến độ.')).toBeNull());
  } finally { vi.useRealTimers(); }
});

it('a lesson without a playable video offers "Đánh dấu đã đọc" and shows the server answer', async () => {
  const lesson = { ...LESSON, video: { source: 'private_host', ref: null, seconds: 60, available: false } };
  install(lesson, { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true });
  const view = mount();
  await screen.findByText('Video chưa sẵn sàng');
  expect(view.container.querySelector('video')).toBeNull();
  expect(view.container.querySelector('iframe')).toBeNull();
  await waitFor(() => expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc' }));
  await screen.findByText('Đã hoàn thành');
  expect(patchWith).toHaveBeenLastCalledWith('/api/course/lessons/l2/progress', { completed: true });
});

it('a YouTube lesson with no recorded duration can be marked done by hand without sending a position', async () => {
  const lesson = { ...LESSON, video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: null, available: true } };
  install(lesson, { video_position_seconds: 125, max_position_seconds: 125, epoch: 1, completed: true });
  mount();
  const markBtn = await screen.findByRole('button', { name: 'Đánh dấu đã học xong' });
  await waitFor(() => expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  fireEvent.click(markBtn);
  await screen.findByText('Đã hoàn thành');
  expect(patchWith).toHaveBeenLastCalledWith('/api/course/lessons/l2/progress', { completed: true });
});

it('a YouTube lesson with a known duration has no manual button (the server completes it)', async () => {
  install();
  mount();
  await screen.findByRole('heading', { level: 1 });
  expect(screen.queryByRole('button', { name: 'Đánh dấu đã học xong' })).toBeNull();
});

it('a reading lesson (no video) has the "Đánh dấu đã đọc" button; done lessons do not', async () => {
  install({ ...LESSON, video: null, progress: { video_position_seconds: 0, completed: true } });
  mount();
  await screen.findByText('Đã hoàn thành');
  expect(screen.queryByRole('button', { name: 'Đánh dấu đã đọc' })).toBeNull();
});

it('403 required is said in words and shows no lesson text', async () => {
  install(httpError(403, 'course_access_required'));
  mount();
  await screen.findByText('Khoá của bạn chưa có nội dung này');
  expect(screen.queryByRole('heading', { level: 1, name: 'Thì quá khứ' })).toBeNull();
});

it('403 required hides activation button and points to teacher + /home when /activate is not live', async () => {
  install(httpError(403, 'course_access_required'));
  mount();
  await screen.findByText('Khoá của bạn chưa có nội dung này');
  expect(screen.queryByRole('link', { name: 'Nhập mã kích hoạt của lớp' })).toBeNull();
  expect(screen.getByText(/nhắn giáo viên để được mở bài/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Hôm nay' }).getAttribute('href')).toBe('/home');
});

it('403 expired says the course has ended', async () => {
  install(httpError(403, 'course_access_expired', { can_renew: true }));
  mount();
  await screen.findByText(/đã hết hạn/);
});

it('403 expired offers re-registration only when the server says renewal is possible', async () => {
  install(httpError(403, 'course_access_expired', { can_renew: true }));
  const first = mount();
  await screen.findByText(/đăng ký lại trên trang khoá/);
  first.unmount();
  install(httpError(403, 'course_access_expired', { can_renew: false }));
  mount();
  await screen.findByText(/hỏi giáo viên để được cấp lại quyền/);
  expect(screen.queryByText(/đăng ký lại trên trang khoá/)).toBeNull();
});

it('404 says the lesson was not found with a way back; 503 offers a retry that reloads', async () => {
  install(httpError(404, 'lesson_not_found'));
  mount();
  await screen.findByText('Không tìm thấy bài học này');
  expect((screen.getByRole('link', { name: 'Về Lộ trình' }) as HTMLAnchorElement).getAttribute('href')).toBe('/course');
  cleanup();

  let calls = 0;
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) return OUTLINE;
    calls += 1;
    if (calls === 1) throw httpError(503, 'course_access_unavailable');
    return LESSON;
  });
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();
  await screen.findByText('Chưa mở được bài, thử lại');
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
});

it('a failing course-name read does not fail the lesson (the code stands in)', async () => {
  getWith = vi.fn(async (path: string) => { if (path.endsWith('/lessons')) throw httpError(500); return LESSON; });
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  expect(screen.getAllByText('C1').length).toBeGreaterThan(0);
});

it('flag off: the route replaces the URL, requests nothing and never loads the lesson chunk', async () => {
  learnerMe.current = { status: 'ready', me: { id: 'u1', learner_v2_enabled: false } };
  install();
  const { default: Route } = await import('@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/page');
  chunkLoaded.mockClear();
  const docReplace = vi.spyOn(documentNavigation, 'replace').mockImplementation(() => {});
  render(<Route />);
  await waitFor(() => expect(replace.mock.calls.length + docReplace.mock.calls.length).toBeGreaterThan(0));
  expect(getWith).not.toHaveBeenCalled();
  expect(patchWith).not.toHaveBeenCalled();
  expect(chunkLoaded).not.toHaveBeenCalled();
  docReplace.mockRestore();
});

it.each([
  [403, 'course_access_expired', { can_renew: true }, 'Tiến độ không được lưu nữa.', 'Gia hạn khoá học'],
  [403, 'course_access_required', {}, 'Tiến độ không được lưu nữa.', 'Xem các khoá học'],
  [404, 'lesson_not_found', {}, 'Bài học này không còn nữa.', 'Xem các khoá học'],
])('a save the server refuses for good (%i %s) says so with a way on, and is not retried', async (status, code, extra, title, link) => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  install(LESSON, { video_position_seconds: 0, max_position_seconds: 0, epoch: 4, completed: false });
  const view = mount();
  await waitFor(() => expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  patchWith.mockImplementation(async (_path: unknown, body: { video_position_seconds?: number }) => {
    if (body.video_position_seconds !== undefined) throw httpError(status, code, extra);
    return { video_position_seconds: 0, max_position_seconds: 0, epoch: 4, completed: false };
  });
  fromPlayer(view, tick(130, 1));
  await waitFor(() => expect(positionCalls().length).toBe(1));
  expect(await screen.findByText(title)).toBeTruthy();
  expect(screen.getByRole('link', { name: link }).getAttribute('href')).toBe('/courses');
  expect(screen.queryByText('Chưa lưu được tiến độ.')).toBeNull();
  fromPlayer(view, tick(140, 2));                                  // playback goes on; no new request is made
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(positionCalls().length).toBe(1);
});

it.each([
  [403, 'course_access_expired', { can_renew: false }, 'Tiến độ không được lưu nữa.'],
  [404, 'lesson_not_found', {}, 'Bài học này không còn nữa.'],
])('an opening save refused for good (%i %s) shows the notice and is not retried', async (status, code, extra, title) => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    install(LESSON, { video_position_seconds: 0, max_position_seconds: 0, epoch: 2, completed: false });
    patchWith.mockImplementation(async () => { throw httpError(status, code, extra); });
    mount();
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
    expect(screen.queryByText('Chưa lưu được tiến độ.')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(patchWith).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it.each([
  [403, 'course_access_expired', { can_renew: true }, 'Tiến độ không được lưu nữa.'],
  [404, 'lesson_not_found', {}, 'Bài học này không còn nữa.'],
])('"Đánh dấu đã đọc" refused for good (%i %s) shows the notice with a way on', async (status, code, extra, title) => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  const lesson = { ...LESSON, video: { source: 'private_host', ref: null, seconds: 60, available: false } };
  install(lesson, { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false });
  mount();
  await screen.findByText('Video chưa sẵn sàng');
  await waitFor(() => expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true }));
  patchWith.mockImplementation(async () => { throw httpError(status, code, extra); });
  fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc' }));
  expect(await screen.findByText(title)).toBeTruthy();
  expect(screen.getByRole('link', { name: /Gia hạn khoá học|Xem các khoá học/ }).getAttribute('href')).toBe('/courses');
  expect(screen.queryByText('Chưa lưu được tiến độ.')).toBeNull();
  expect(screen.queryByText('Đã hoàn thành')).toBeNull();
  // once refused for good the mark button is gone, so no further PATCH can be sent from it
  expect(screen.queryByRole('button', { name: 'Đánh dấu đã đọc' })).toBeNull();
});

// H102: the three "mark as done" buttons, one per lesson shape. Each is the same `markRead` path, so a refusal
// or a server error must read the same from any of them.
const MARK_CASES = [
  ['a video the API does not release', { ...LESSON, video: { source: 'private_host', ref: null, seconds: 60, available: false } }, 'Đánh dấu đã đọc'],
  ['a YouTube video with no recorded duration', { ...LESSON, video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: null, available: true } }, 'Đánh dấu đã học xong'],
  ['a reading lesson', { ...LESSON, video: null }, 'Đánh dấu đã đọc'],
] as const;

function installMark(lesson: unknown, onComplete: () => unknown) {
  install(lesson);
  patchWith.mockImplementation(async (_path: unknown, body: { completed?: boolean }) => {
    if (body.completed) return onComplete();
    return { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false };
  });
}
// The page tells the server it was drawn (`opened`) before anything else; press a button only after that has landed.
async function mountAndSettle() {
  mount();
  await waitFor(() => expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
const completedCalls = () => patchWith.mock.calls.filter(([, body]) => (body as { completed?: boolean }).completed === true);

describe.each(MARK_CASES)('%s: the mark button', (_name, lesson, label) => {
  it.each([
    [403, 'course_access_expired', { can_renew: true }, 'Tiến độ không được lưu nữa.', 'Gia hạn khoá học'],
    [403, 'course_access_required', {}, 'Tiến độ không được lưu nữa.', 'Xem các khoá học'],
    [404, 'lesson_not_found', {}, 'Bài học này không còn nữa.', 'Xem các khoá học'],
  ])('a refusal for good (%i %s) shows the notice and every mark button goes away', async (status, code, extra, title, link) => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    installMark(lesson, () => { throw httpError(status, code, extra); });
    await mountAndSettle();
    fireEvent.click(await screen.findByRole('button', { name: label }));
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByRole('link', { name: link }).getAttribute('href')).toBe('/courses');
    expect(screen.queryByText('Chưa lưu được tiến độ.')).toBeNull();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(completedCalls().length).toBe(1);
  });

  it('a server error says so, keeps the button, and pressing it again writes once more and clears the notice', async () => {
    let calls = 0;
    installMark(lesson, () => {
      calls += 1;
      if (calls === 1) throw httpError(503, 'course_access_unavailable');
      return { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true };
    });
    await mountAndSettle();
    fireEvent.click(await screen.findByRole('button', { name: label }));
    expect(await screen.findByText('Chưa lưu được tiến độ.')).toBeTruthy();
    expect(completedCalls().length).toBe(1);                         // not retried by itself
    fireEvent.click(screen.getByRole('button', { name: label }));
    await screen.findByText('Đã hoàn thành');
    expect(screen.queryByText('Chưa lưu được tiến độ.')).toBeNull();
    expect(completedCalls().length).toBe(2);                         // one write per press
  });
});

it('a 503 on the lesson load retried by the button loads once more and sends `opened` once, not twice', async () => {
  let loads = 0;
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) return OUTLINE;
    loads += 1;
    if (loads === 1) throw httpError(503, 'course_access_unavailable');
    return LESSON;
  });
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();
  await screen.findByText('Chưa mở được bài, thử lại');
  expect(patchWith).not.toHaveBeenCalled();                          // nothing is written for a lesson that did not load
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(patchWith.mock.calls.filter(([, body]) => (body as { opened?: boolean }).opened).length).toBe(1));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(loads).toBe(2);
  expect(patchWith.mock.calls.filter(([, body]) => (body as { opened?: boolean }).opened).length).toBe(1);
});

it('last lesson completed shows course completion block with Thi thử & Về Lộ trình while keeping Bài trước', async () => {
  const LAST = {
    ...LESSON,
    lesson_id: 'l2', lesson_code: 'B02', next: null,
    progress: { video_position_seconds: 0, completed: true },
  };
  const ALL_DONE_OUTLINE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'video', video_seconds: 600, has_practice: false, state: 'done' },
      ],
    }],
  };
  getWith = vi.fn(async (path: string) => (path.endsWith('/lessons') ? ALL_DONE_OUTLINE : LAST));
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();

  expect(await screen.findByRole('heading', { name: 'Bạn đã học xong khoá', level: 2 })).toBeTruthy();
  expect(screen.getByText('Đã học 2 trên 2 bài của Grammar nền tảng.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Thi thử' }).getAttribute('href')).toBe('/tests');
  expect(screen.getByRole('link', { name: 'Về Lộ trình' }).getAttribute('href')).toBe('/course');
  expect(screen.getByRole('link', { name: /Bài trước/ }).getAttribute('href')).toBe('/course/learn/C1/B01');
  expect(screen.queryByRole('button', { name: /Bắt đầu luyện/ })).toBeNull();
});

it('last lesson completed does not show course completion when an earlier lesson is still unfinished', async () => {
  const LAST = { ...LESSON, lesson_id: 'l2', lesson_code: 'B02', next: null, progress: { video_position_seconds: 0, completed: true } };
  const PARTIAL_OUTLINE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'todo' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'video', video_seconds: 600, has_practice: false, state: 'done' },
      ],
    }],
  };
  getWith = vi.fn(async (path: string) => (path.endsWith('/lessons') ? PARTIAL_OUTLINE : LAST));
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();

  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(screen.getByRole('link', { name: /Bài trước/ })).toBeTruthy());
  expect(screen.queryByRole('heading', { name: 'Bạn đã học xong khoá' })).toBeNull();
});

it('last lesson completed does not show course completion when outline fetch fails', async () => {
  const LAST = { ...LESSON, lesson_id: 'l2', lesson_code: 'B02', next: null, progress: { video_position_seconds: 0, completed: true } };
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) throw httpError(503);
    return LAST;
  });
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();

  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/C1/lessons', undefined, expect.anything()));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.getByRole('link', { name: /Bài trước/ }).getAttribute('href')).toBe('/course/learn/C1/B01');
  expect(screen.queryByRole('heading', { name: 'Bạn đã học xong khoá' })).toBeNull();
});

it('last lesson completed does not show course completion when outline stages are empty', async () => {
  const LAST = { ...LESSON, lesson_id: 'l2', lesson_code: 'B02', next: null, progress: { video_position_seconds: 0, completed: true } };
  install(LAST, { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true });
  mount();

  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  await waitFor(() => expect(screen.getAllByText('Grammar nền tảng').length).toBeGreaterThan(0));
  expect(screen.getByRole('link', { name: /Bài trước/ }).getAttribute('href')).toBe('/course/learn/C1/B01');
  expect(screen.queryByRole('heading', { name: 'Bạn đã học xong khoá' })).toBeNull();
});

it('in-session completion refreshes the outline before showing course completion (new lesson hides banner)', async () => {
  const UNFINISHED_LAST = {
    ...LESSON,
    lesson_id: 'l2', lesson_code: 'B02', next: null, video: null,
    progress: { video_position_seconds: 0, completed: false },
  };
  const INITIAL_OUTLINE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'reading', video_seconds: null, has_practice: false, state: 'todo' },
      ],
    }],
  };
  const REFRESHED_WITH_NEW_LESSON = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'reading', video_seconds: null, has_practice: false, state: 'done' },
        { lesson_id: 'l3', lesson_code: 'B03', lesson_no: 3, title: 'Bài mới', kind: 'reading', video_seconds: null, has_practice: false, state: 'todo' },
      ],
    }],
  };

  let outlineReads = 0;
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) {
      outlineReads += 1;
      return outlineReads === 1 ? INITIAL_OUTLINE : REFRESHED_WITH_NEW_LESSON;
    }
    return UNFINISHED_LAST;
  });
  patchWith = vi.fn(async (_path: unknown, body: { completed?: boolean }) => ({
    video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: Boolean(body.completed),
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  await mountAndSettle();

  fireEvent.click(await screen.findByRole('button', { name: 'Đánh dấu đã đọc' }));
  await screen.findByText('Đã hoàn thành');
  await waitFor(() => expect(outlineReads).toBe(2));
  expect(screen.queryByRole('heading', { name: 'Bạn đã học xong khoá' })).toBeNull();
});

it('in-session completion renders course completion once refreshed outline confirms current lesson is final and all done', async () => {
  const UNFINISHED_LAST = {
    ...LESSON,
    lesson_id: 'l2', lesson_code: 'B02', next: null, video: null,
    progress: { video_position_seconds: 0, completed: false },
  };
  const INITIAL_OUTLINE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'reading', video_seconds: null, has_practice: false, state: 'todo' },
      ],
    }],
  };
  const CONFIRMED_ALL_DONE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'reading', video_seconds: null, has_practice: false, state: 'done' },
      ],
    }],
  };

  let outlineReads = 0;
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) {
      outlineReads += 1;
      return outlineReads === 1 ? INITIAL_OUTLINE : CONFIRMED_ALL_DONE;
    }
    return UNFINISHED_LAST;
  });
  patchWith = vi.fn(async (_path: unknown, body: { completed?: boolean }) => ({
    video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: Boolean(body.completed),
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  await mountAndSettle();

  fireEvent.click(await screen.findByRole('button', { name: 'Đánh dấu đã đọc' }));
  expect(await screen.findByRole('heading', { name: 'Bạn đã học xong khoá', level: 2 })).toBeTruthy();
  expect(screen.getByText('Đã học 2 trên 2 bài của Grammar nền tảng.')).toBeTruthy();
  expect(outlineReads).toBe(2);
});

it('in-session completion hides course completion when refreshed outline still marks final lesson current', async () => {
  const UNFINISHED_LAST = {
    ...LESSON,
    lesson_id: 'l2', lesson_code: 'B02', next: null, video: null,
    progress: { video_position_seconds: 0, completed: false },
  };
  const INITIAL_OUTLINE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'reading', video_seconds: null, has_practice: false, state: 'current' },
      ],
    }],
  };

  let outlineReads = 0;
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) {
      outlineReads += 1;
      return INITIAL_OUTLINE;
    }
    return UNFINISHED_LAST;
  });
  patchWith = vi.fn(async (_path: unknown, body: { completed?: boolean }) => ({
    video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: Boolean(body.completed),
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  await mountAndSettle();

  fireEvent.click(await screen.findByRole('button', { name: 'Đánh dấu đã đọc' }));
  await screen.findByText('Đã hoàn thành');
  await waitFor(() => expect(outlineReads).toBe(2));
  expect(screen.queryByRole('heading', { name: 'Bạn đã học xong khoá' })).toBeNull();
});

it('stage-grouped outline picks highest lesson_no when lessons interleave across stages', async () => {
  const HIGHEST_NO_LAST = {
    ...LESSON,
    lesson_id: 'l3', lesson_code: 'B03', next: null,
    progress: { video_position_seconds: 0, completed: true },
  };
  const INTERLEAVED_OUTLINE = {
    ...OUTLINE,
    stages: [
      {
        stage_no: 1, title: 'Chặng 1',
        lessons: [
          { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
          { lesson_id: 'l3', lesson_code: 'B03', lesson_no: 3, title: 'Thì quá khứ', kind: 'video', video_seconds: 600, has_practice: false, state: 'done' },
        ],
      },
      {
        stage_no: 2, title: 'Chặng 2',
        lessons: [
          { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Bài 2', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        ],
      },
    ],
  };
  getWith = vi.fn(async (path: string) => (path.endsWith('/lessons') ? INTERLEAVED_OUTLINE : HIGHEST_NO_LAST));
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: true }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();

  expect(await screen.findByRole('heading', { name: 'Bạn đã học xong khoá', level: 2 })).toBeTruthy();
  expect(screen.getByText('Đã học 3 trên 3 bài của Grammar nền tảng.')).toBeTruthy();
});

it('in-session completion hides course completion when refreshed outline fails', async () => {
  const UNFINISHED_LAST = {
    ...LESSON,
    lesson_id: 'l2', lesson_code: 'B02', next: null, video: null,
    progress: { video_position_seconds: 0, completed: false },
  };
  const INITIAL_OUTLINE = {
    ...OUTLINE,
    stages: [{
      stage_no: 1, title: 'Chặng 1',
      lessons: [
        { lesson_id: 'l1', lesson_code: 'B01', lesson_no: 1, title: 'Bài 1', kind: 'video', video_seconds: 120, has_practice: false, state: 'done' },
        { lesson_id: 'l2', lesson_code: 'B02', lesson_no: 2, title: 'Thì quá khứ', kind: 'reading', video_seconds: null, has_practice: false, state: 'todo' },
      ],
    }],
  };

  let outlineReads = 0;
  getWith = vi.fn(async (path: string) => {
    if (path.endsWith('/lessons')) {
      outlineReads += 1;
      if (outlineReads >= 2) throw httpError(503);
      return INITIAL_OUTLINE;
    }
    return UNFINISHED_LAST;
  });
  patchWith = vi.fn(async (_path: unknown, body: { completed?: boolean }) => ({
    video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: Boolean(body.completed),
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  await mountAndSettle();

  fireEvent.click(await screen.findByRole('button', { name: 'Đánh dấu đã đọc' }));
  await screen.findByText('Đã hoàn thành');
  await waitFor(() => expect(outlineReads).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByRole('heading', { name: 'Bạn đã học xong khoá' })).toBeNull();
});

it('practice block renders unattempted, attempted, and hidden states (D-022)', async () => {
  install({
    ...LESSON,
    practice: { bank_id: 'bank-uuid-1', bank_slug: 'Q-B02', question_count: 12, last_score: null },
  });
  const first = mount();
  expect(await screen.findByRole('heading', { name: 'Luyện tập · 12 câu', level: 2 })).toBeTruthy();
  const startLink = screen.getByRole('link', { name: 'Bắt đầu luyện' }) as HTMLAnchorElement;
  expect(startLink.getAttribute('href')).toBe('/quiz?bank=bank-uuid-1&course_lesson_id=l2&return_to=%2Fcourse%2Flearn%2FC1%2FB02');
  expect(screen.queryByText(/Lần gần nhất:/)).toBeNull();
  first.unmount();

  install({
    ...LESSON,
    practice: {
      bank_id: 'bank-uuid-1', bank_slug: 'Q-B02', question_count: 12,
      last_score: { score: 10, total: 12, attempted_at: '2026-12-01T10:00:00Z' },
    },
  });
  const second = mount();
  expect(await screen.findByText('Lần gần nhất: 10/12')).toBeTruthy();
  const retryLink = screen.getByRole('link', { name: 'Luyện lại' }) as HTMLAnchorElement;
  expect(retryLink.getAttribute('href')).toBe('/quiz?bank=bank-uuid-1&course_lesson_id=l2&return_to=%2Fcourse%2Flearn%2FC1%2FB02');
  second.unmount();

  install({ ...LESSON, practice: null });
  mount();
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
  expect(screen.queryByRole('heading', { name: /Luyện tập/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /Bắt đầu luyện|Luyện lại/ })).toBeNull();
});

it.each([
  [403, 'course_access_expired', { can_renew: true }, 'Tiến độ không được lưu nữa.'],
  [403, 'course_access_required', {}, 'Tiến độ không được lưu nữa.'],
  [404, 'lesson_not_found', {}, 'Bài học này không còn nữa.'],
])('K-D52-S021: with AVER_PUBLIC_COMMERCE off (%i %s), save-refused notice links to /account instead of /courses', async (status, code, extra, title) => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '');
  install(LESSON, { video_position_seconds: 0, max_position_seconds: 0, epoch: 1, completed: false });
  patchWith.mockImplementation(async () => { throw httpError(status, code, extra); });
  mount();
  expect(await screen.findByText(title)).toBeTruthy();
  const fallbackLink = screen.getByRole('link', { name: 'Khoá học và lượt AI' }) as HTMLAnchorElement;
  expect(fallbackLink.getAttribute('href')).toBe('/account');
  expect(screen.queryByRole('link', { name: /Gia hạn khoá học|Xem các khoá học/ })).toBeNull();
  expect(document.querySelector('a[href="/courses"]')).toBeNull();
});

describe('reading column', () => {
  // Widths are measured in a browser; here only which layout the page asks for.
  it.each([
    ['headings', BODY, true],
    ['no headings', 'Một đoạn.\n\n- Ý một\n- Ý hai\n', false],
    ['only a level-1 heading', '# Tên bài\n\nMột đoạn.\n', false],
    ['no text at all', '', false],
  ])('a lesson with %s keeps room for "Trong bài này" only when the list is drawn', async (_name, body, listed) => {
    install({ ...LESSON, body_md: body });
    const view = mount();
    await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
    const column = view.container.querySelector('article')?.parentElement as HTMLElement;
    expect(screen.queryByRole('navigation', { name: 'Trong bài này' }) !== null).toBe(listed);
    expect(column.classList.contains(styles.withToc)).toBe(listed);
    expect(column.classList.contains(styles.withoutToc)).toBe(!listed);
  });
});

describe('browser tab title', () => {
  const page = (lessonCode: string) => <LessonPage key={lessonCode} courseCode="C1" lessonCode={lessonCode} />;
  beforeEach(() => { document.title = LESSON_TAB_TITLE; });

  it('names the lesson once it is open, not before', async () => {
    let open: (value: unknown) => void = () => {};
    install();
    getWith.mockImplementation((path: string) => (path.endsWith('/lessons')
      ? Promise.resolve(OUTLINE)
      : new Promise((resolve) => { open = resolve; })));
    render(page('B02'));
    await waitFor(() => expect(getWith.mock.calls.some(([path]) => /B02$/.test(path as string))).toBe(true));
    expect(document.title).toBe(LESSON_TAB_TITLE);
    await act(async () => { open(LESSON); });
    await waitFor(() => expect(document.title).toBe('Thì quá khứ — Aver Learning'));
  });

  it('a refused lesson does not show a name', async () => {
    install(httpError(403, 'course_access_required'));
    render(page('B02'));
    await waitFor(() => expect(screen.queryByText('Đang tải bài giảng')).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Thì quá khứ' })).toBeNull();
    expect(document.title).toBe(LESSON_TAB_TITLE);
  });

  it('moving on to a refused lesson drops the previous name at once', async () => {
    install({ ...LESSON, title: 'Thì  quá khứ' }); // the browser collapses the double space
    const view = render(page('B02'));
    await waitFor(() => expect(document.title).toBe('Thì quá khứ — Aver Learning'));
    install(httpError(403, 'course_access_required'));
    view.rerender(page('B03'));
    expect(document.title).toBe(LESSON_TAB_TITLE);
    await waitFor(() => expect(screen.queryByText('Đang tải bài giảng')).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Thì quá khứ' })).toBeNull();
    expect(document.title).toBe(LESSON_TAB_TITLE);
  });

  it('leaving keeps the title the next page has already set', async () => {
    install();
    const view = render(page('B02'));
    await waitFor(() => expect(document.title).toBe('Thì quá khứ — Aver Learning'));
    document.title = 'Lộ trình — Aver Learning';
    view.unmount();
    expect(document.title).toBe('Lộ trình — Aver Learning');
  });
});
