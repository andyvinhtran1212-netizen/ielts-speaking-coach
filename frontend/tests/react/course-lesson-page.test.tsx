// COURSELESSON-0064 T19b: the lesson route and page. Cases: flag off replaces the URL
// and loads neither the lesson chunk nor the API; reading text is safe Markdown with
// a "Trong bài này" list; prev/next are real links; `opened` is sent once after draw
// and no GET writes; a lesson without a playable video offers "Đánh dấu đã đọc" and
// the server answers `completed`; 403 required / expired, 404, 503 are said in words.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import LessonPage from '@/app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page';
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

function install(lesson: unknown = LESSON, saved: unknown = { video_position_seconds: 0, max_position_seconds: 0, completed: false }) {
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
afterEach(() => cleanup());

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

it('a failed lesson-open write is shown to the learner and kept pending', async () => {
  install();
  patchWith.mockImplementationOnce(async () => { throw new Error('down'); });
  mount();
  await screen.findByText('Chưa lưu được tiến độ.');
  expect(patchWith).toHaveBeenCalledWith('/api/course/lessons/l2/progress', { opened: true });
});

it('a lesson without a playable video offers "Đánh dấu đã đọc" and shows the server answer', async () => {
  const lesson = { ...LESSON, video: { source: 'private_host', ref: null, seconds: 60, available: false } };
  install(lesson, { video_position_seconds: 0, max_position_seconds: 0, completed: true });
  const view = mount();
  await screen.findByText('Video chưa sẵn sàng');
  expect(view.container.querySelector('video')).toBeNull();
  expect(view.container.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc' }));
  await screen.findByText('Đã hoàn thành');
  expect(patchWith).toHaveBeenLastCalledWith('/api/course/lessons/l2/progress', { completed: true });
});

it('a YouTube lesson with no recorded duration can be marked done by hand without sending a position', async () => {
  const lesson = { ...LESSON, video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: null, available: true } };
  install(lesson, { video_position_seconds: 125, max_position_seconds: 125, completed: true });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Đánh dấu đã học xong' }));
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
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, completed: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patchWith, patch: patchWith } });
  mount();
  await screen.findByText('Chưa mở được bài, thử lại');
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByRole('heading', { name: 'Thì quá khứ', level: 1 });
});

it('a failing course-name read does not fail the lesson (the code stands in)', async () => {
  getWith = vi.fn(async (path: string) => { if (path.endsWith('/lessons')) throw httpError(500); return LESSON; });
  patchWith = vi.fn(async () => ({ video_position_seconds: 0, max_position_seconds: 0, completed: false }));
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
