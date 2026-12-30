// LEARNERCORE-0063 T15 (amendment 1): the Lộ trình page (`course-hub.tsx`).
// Cases from plan.md "T15": class only → replace to the assigned work before
// any group is drawn; online only → the class group folds with aria-expanded;
// n = 0 shows no number; the class card hidden without a class; lessons 404 →
// "Bài học của khoá sẽ mở dần"; lessons 500 → only the lesson block errors;
// an expired course shows "Đã hết hạn" and no lesson list; buy links hidden
// while their pages are not live; one account's data never drawn for another.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CourseHubPage } from '@/app/(authed-v2-course)/course/course-hub';
import CoursePage from '@/app/(authed-v2-course)/course/page';
import { classMeta, mergeCourse, normalizeCourse, selectedCourse } from '@/lib/course-hub-model.mjs';
import { documentNavigation } from '@/lib/tree-replace';

const learnerMe = vi.hoisted(() => ({ current: { status: 'loading', me: null } as { status: string; me: Record<string, unknown> | null } }));
vi.mock('@/components/learner/learner-frame', () => ({ useLearnerMe: () => learnerMe.current }));

const auth = vi.hoisted(() => ({ status: 'signed-in' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

const replace = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ replace, push: () => {} }));
const search = vi.hoisted(() => ({ value: '' }));
vi.mock('next/navigation', () => ({
  // Stable like Next's router: a new object per render would re-run every effect.
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(search.value),
}));

function online(code: string, over: Record<string, unknown> = {}) {
  return { course_code: code, product_slug: code.toLowerCase(), title: `Khoá ${code}`, state: 'active',
    days_left: 12, expires_at: null, can_renew: false, progress: null, credits_left: 18, ...over };
}

function payload(over: Record<string, unknown> = {}) {
  return { online: [], other_products: [], class: null, assigned_open: 0, has_online: false,
    has_class: false, selected: null, degraded: [], ...over };
}

const LESSONS = {
  course: { code: 'G1', title: 'Grammar', access: { expires_at: null, can_renew: false } },
  coming_soon: false,
  stages: [{ stage_no: 1, title: 'Câu đơn', lessons: [
    { lesson_id: 'l1', lesson_code: 'b1', lesson_no: 1, title: 'Thì hiện tại', kind: 'video', video_seconds: 300, has_practice: true, state: 'done' },
    { lesson_id: 'l2', lesson_code: 'b2', lesson_no: 2, title: 'Thì quá khứ', kind: 'video', video_seconds: 300, has_practice: false, state: 'next' },
  ] }],
};

let getWith: ReturnType<typeof vi.fn>;

function mount(course: unknown, lessons: (path: string) => unknown = () => LESSONS, accountId = 'learner-1') {
  getWith = vi.fn(async (path: string) => {
    if (path === '/api/student/course') return course;
    const answer = lessons(path);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  return render(<CourseHubPage accountId={accountId} />);
}

function httpError(status: number, code: string | null = null) {
  return Object.assign(new Error(`HTTP ${status}`), { status, code });
}

let docReplace: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  search.value = '';
  auth.status = 'signed-in';
  learnerMe.current = { status: 'loading', me: null };
  // `/my-class` is in the legacy tree: a full document replacement (UIBASE-0056 FR-015).
  docReplace = vi.spyOn(documentNavigation, 'replace').mockImplementation(() => {});
});
afterEach(() => { cleanup(); replace.mockReset(); docReplace.mockRestore(); vi.unstubAllEnvs(); });

it('class only (no online grant at all): replaces to the assigned work and draws no group (FR-035)', async () => {
  mount(payload({ has_class: true, class: { name: 'A1', teacher_name: null, course_title: null, repractice: [] } }));
  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/course/assigned'));
  // Into the legacy tree: never a soft replace that keeps the v2 stylesheets.
  expect(replace).not.toHaveBeenCalled();
  expect(screen.queryByRole('region', { name: 'Khoá online của bạn' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Khoá của lớp' })).toBeNull();
});

it('class only but the online part failed: no redirect, the online group shows its error', async () => {
  mount(payload({ has_class: true, class: { name: 'A1', teacher_name: null, course_title: null, repractice: [] },
    degraded: ['online'] }));
  const group = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(within(group).getByText('Phần này chưa tải được. Các phần khác vẫn dùng được.')).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
  expect(docReplace).not.toHaveBeenCalled();
});

it('online only: the class group folds to one line that opens with aria-expanded (FR-033)', async () => {
  mount(payload({ online: [online('G1')], has_online: true, selected: 'G1' }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  const toggle = within(group).getByRole('button', { name: 'Khoá của lớp' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(within(group).queryByText(/Bạn chưa vào lớp nào/)).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(within(group).getByText(/Bạn chưa vào lớp nào/)).toBeTruthy();
  // The flow note stays under the group (FR-036).
  expect(within(group).getByText('Speaking: AI chấm và trả ngay. Writing: AI chấm, giáo viên duyệt rồi mới trả')).toBeTruthy();
});

it('cards: n = 0 shows no number, n > 0 shows it, the class card is hidden without a class (FR-030)', async () => {
  mount(payload({ online: [online('G1')], has_online: true, assigned_open: 0 }));
  const cards = await screen.findByRole('navigation', { name: 'Lộ trình' });
  expect(within(cards).getByRole('link', { name: 'Bài được giao' }).getAttribute('href')).toBe('/course/assigned');
  expect(within(cards).queryByText('Buổi học và tài liệu lớp')).toBeNull();
  cleanup();
  mount(payload({ online: [online('G1')], has_online: true, assigned_open: 3, has_class: true,
    class: { name: 'A1', teacher_name: 'Cô Lan', course_title: 'IELTS 6.5', repractice: [] } }));
  const again = await screen.findByRole('navigation', { name: 'Lộ trình' });
  expect(within(again).getByRole('link', { name: 'Bài được giao (3)' })).toBeTruthy();
  // /course/class is live since G07-T30c: with a class, the third card links there.
  expect(within(again).getByRole('link', { name: 'Buổi học và tài liệu lớp' }).getAttribute('href')).toBe('/course/class');
  expect(screen.getByText('Lớp A1 · giáo viên Cô Lan · IELTS 6.5')).toBeTruthy();
});

it('online row: days left, this grant\'s own credits, lessons by stage with text states (FR-031, FR-034)', async () => {
  mount(payload({ online: [online('G1', { progress: { done: 3, total: 24 } })], has_online: true, selected: 'G1' }));
  const group = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(within(group).getByText('còn 12 ngày · 3/24 bài · Còn 18 lượt chấm AI')).toBeTruthy();
  const lessons = await screen.findByRole('region', { name: 'Bài học của khoá' });
  await within(lessons).findByText('Bài 1. Thì hiện tại');
  expect(within(lessons).getByText('Đã xong')).toBeTruthy();
  expect(within(lessons).getByText('Tiếp theo')).toBeTruthy();
  // COURSELESSON-0064 T19b: /course/learn/... is live, so each lesson is a link to its page.
  expect(within(lessons).getByRole('link', { name: 'Bài 2. Thì quá khứ' }).getAttribute('href')).toBe('/course/learn/G1/b2');
  expect(within(lessons).getAllByRole('link')).toHaveLength(2);
  expect(getWith).toHaveBeenCalledWith('/api/course/G1/lessons', undefined, expect.anything());
});

it('lessons 404: "Bài học của khoá sẽ mở dần", never an empty block', async () => {
  mount(payload({ online: [online('G1')], has_online: true, selected: 'G1' }), () => httpError(404, 'course_not_found'));
  expect(await screen.findByText('Bài học của khoá sẽ mở dần.')).toBeTruthy();
});

it('lessons 500: only the lesson block errors and retries; the groups stay', async () => {
  let calls = 0;
  mount(payload({ online: [online('G1')], has_online: true, selected: 'G1' }), () => {
    calls += 1;
    return calls === 1 ? httpError(500) : LESSONS;
  });
  const lessons = await screen.findByRole('region', { name: 'Bài học của khoá' });
  expect(await within(lessons).findByText('Chưa tải được bài học')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Khoá online của bạn' })).toBeTruthy();
  fireEvent.click(within(lessons).getByRole('button', { name: 'Thử lại' }));
  expect(await within(lessons).findByText('Bài 2. Thì quá khứ')).toBeTruthy();
});

it('expired course: "Đã hết hạn", no renewal with commerce off, no lesson list (FR-037)', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '');
  search.value = 'course=OLD';
  mount(payload({ online: [online('OLD', { state: 'expired', days_left: null, can_renew: true, progress: { done: 5, total: 20 } })],
    has_online: true, selected: null }));
  const group = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(within(group).getByText('Đã hết hạn · 5/20 bài · Còn 18 lượt chấm AI')).toBeTruthy();
  expect(within(group).getByText('Đăng ký lại để học tiếp từ bài đang dở.')).toBeTruthy();
  expect(within(group).queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  expect(await screen.findByText('Khoá đã hết hạn.')).toBeTruthy();
  expect(getWith).not.toHaveBeenCalledWith('/api/course/OLD/lessons', undefined, expect.anything());
});

// Intentional D-150 contract update: "Đăng ký lại" now links directly to `/courses/<slug>/enroll`.
it('eligible expired courses link to their course enroll page when commerce is on (FR-037, D-150)', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload({
    online: [
      online('OLD', { state: 'expired', can_renew: true }),
      online('OLDER', { state: 'expired', can_renew: false }),
    ],
    other_products: [{ slug: 'unowned-course', title: 'Khoá khác', status: 'coming_soon' }],
    has_online: true,
  }));

  expect((await screen.findByRole('link', { name: 'Đăng ký lại' })).getAttribute('href')).toBe('/courses/old/enroll');
  expect(screen.getByRole('link', { name: 'Xem khoá' }).getAttribute('href')).toBe('/courses/unowned-course');
});

it('D-150: expired course without product slug falls back "Đăng ký lại" to /courses when commerce is on', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload({
    online: [online('OLD', { state: 'expired', can_renew: true, product_slug: null })],
    has_online: true,
  }));

  expect((await screen.findByRole('link', { name: 'Đăng ký lại' })).getAttribute('href')).toBe('/courses');
});

it('switching to an expired course drops the pending lessons of the previous one (FR-037)', async () => {
  let releaseG1: (value: unknown) => void = () => {};
  const lessonSignals: AbortSignal[] = [];
  const course = payload({ online: [online('G1'), online('OLD', { state: 'expired', days_left: null })],
    has_online: true, selected: 'G1' });
  getWith = vi.fn((path: string, _q: unknown, opts?: { signal?: AbortSignal }) => {
    if (path === '/api/student/course') return Promise.resolve(course);
    if (opts?.signal) lessonSignals.push(opts.signal);
    return new Promise((resolve) => { releaseG1 = resolve; });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  const view = render(<CourseHubPage accountId="learner-1" />);
  await waitFor(() => expect(lessonSignals.length).toBe(1));
  search.value = 'course=OLD';
  view.rerender(<CourseHubPage accountId="learner-1" />);
  expect(await screen.findByText('Khoá đã hết hạn.')).toBeTruthy();
  expect(lessonSignals[0].aborted).toBe(true);
  await act(async () => { releaseG1(LESSONS); });
  expect(screen.getByText('Khoá đã hết hạn.')).toBeTruthy();
  expect(screen.queryByText('Bài 2. Thì quá khứ')).toBeNull();
});

it('no course, no class: empty online state exposes live library and account links without dead /login activation or "dự kiến"', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '');
  mount(payload());
  const onlineGroup = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(within(onlineGroup).getByText(/Bạn chưa đăng ký khoá online nào/)).toBeTruthy();
  expect(onlineGroup.textContent).not.toContain('dự kiến');
  expect(within(onlineGroup).queryByRole('link', { name: 'Nhập mã kích hoạt' })).toBeNull();
  const libLink = within(onlineGroup).getByRole('link', { name: 'Đọc thư viện miễn phí' });
  const accLink = within(onlineGroup).getByRole('link', { name: 'Khoá học và lượt AI' });
  expect(libLink.getAttribute('href')).toBe('/library');
  expect(accLink.getAttribute('href')).toBe('/account');
  expect(fireEvent.click(libLink)).toBe(true);
  expect(fireEvent.click(accLink)).toBe(true);
  expect(within(onlineGroup).queryByRole('link', { name: 'Xem các khoá' })).toBeNull();
  const classGroup = screen.getByRole('region', { name: 'Khoá của lớp' });
  expect(within(classGroup).getByText(/Bạn chưa vào lớp nào/)).toBeTruthy();
  expect(classGroup.textContent).not.toContain('nhập mã');
  expect(within(classGroup).queryByRole('link', { name: 'Nhập mã kích hoạt' })).toBeNull();
  expect(within(classGroup).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
  expect(within(classGroup).getByRole('link', { name: 'Đọc thư viện miễn phí' }).getAttribute('href')).toBe('/library');
  expect(within(classGroup).getByRole('link', { name: 'Xem trợ giúp' }).getAttribute('href')).toBe('/help');
  expect(document.body.textContent).not.toContain('cấp mã');
  expect(screen.getByText(/do giáo viên hoặc quản trị viên mở cho bạn/)).toBeTruthy();
  expect(screen.queryByText('Khoá online khác · dự kiến')).toBeNull();
  expect(replace).not.toHaveBeenCalled();
  expect(docReplace).not.toHaveBeenCalled();
});

it('exposes live shortcuts to Grammar Wiki, Từ vựng, Từ vựng của bạn, Luyện tập, and Tiến độ on /course (K-D52-S060)', async () => {
  mount(payload({ online: [online('G1')], has_online: true, selected: 'G1' }));
  const resources = await screen.findByRole('region', { name: 'Tài nguyên và luyện tập bổ trợ' });
  const links = within(resources).getAllByRole('link');
  expect(links.map((link) => link.querySelector('span')?.textContent)).toEqual([
    'Grammar Wiki',
    'Từ vựng',
    'Từ vựng của bạn',
    'Luyện tập',
    'Tiến độ',
  ]);
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/grammar',
    '/vocabulary',
    '/vocabulary/hub',
    '/practice',
    '/progress',
  ]);
  expect(resources.textContent).not.toContain('kho từ cá nhân');
});

it('no course with commerce enabled keeps "Xem các khoá" alongside live library and account links', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload());
  const onlineGroup = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(within(onlineGroup).queryByRole('link', { name: 'Nhập mã kích hoạt' })).toBeNull();
  expect(within(onlineGroup).getByRole('link', { name: 'Đọc thư viện miễn phí' }).getAttribute('href')).toBe('/library');
  expect(within(onlineGroup).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
  expect(within(onlineGroup).getByRole('link', { name: 'Xem các khoá' }).getAttribute('href')).toBe('/courses');
});

it('omits "Xem khoá" links for other_products when AVER_PUBLIC_COMMERCE is off', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '');
  mount(payload({ other_products: [{ slug: 'writing-course', title: 'Writing', status: 'open' }] }));
  const onlineGroup = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(within(onlineGroup).queryByRole('link', { name: 'Xem khoá' })).toBeNull();
  expect(within(onlineGroup).getByRole('link', { name: 'Đọc thư viện miễn phí' }).getAttribute('href')).toBe('/library');
});

it('?course= picks a course on the page; "Xem bài học" replaces the query', async () => {
  search.value = 'course=G2';
  mount(payload({ online: [online('G1'), online('G2')], has_online: true, selected: 'G1' }));
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/G2/lessons', undefined, expect.anything()));
  fireEvent.click(screen.getByRole('button', { name: 'Xem bài học: Khoá G1' }));
  expect(replace).toHaveBeenCalledWith('/course?course=G1', { scroll: false });
});

it('a failed page load shows one notice with a retry', async () => {
  getWith = vi.fn().mockRejectedValueOnce(httpError(500)).mockResolvedValueOnce(payload());
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  render(<CourseHubPage accountId="learner-1" />);
  expect(await screen.findByText('Chưa tải được Lộ trình')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Tài nguyên và luyện tập bổ trợ' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByRole('region', { name: 'Khoá online của bạn' })).toBeTruthy();
});

it('an account switch drops the previous account\'s pending answer', async () => {
  let releaseA: (value: unknown) => void = () => {};
  const signals: AbortSignal[] = [];
  getWith = vi.fn((path: string, _q: unknown, opts?: { signal?: AbortSignal }) => {
    if (path !== '/api/student/course') return new Promise(() => {});
    if (opts?.signal) signals.push(opts.signal);
    if (signals.length === 1) return new Promise((resolve) => { releaseA = resolve; });
    return Promise.resolve(payload());
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  const view = render(<CourseHubPage accountId="account-a" />);
  await waitFor(() => expect(signals.length).toBe(1));
  view.rerender(<CourseHubPage accountId="account-b" />);
  await waitFor(() => expect(signals.length).toBe(2));
  expect(signals[0].aborted).toBe(true);
  await act(async () => { releaseA(payload({ online: [online('A-ONLY')], has_online: true })); });
  await screen.findByRole('region', { name: 'Khoá online của bạn' });
  expect(screen.queryByText('Khoá A-ONLY')).toBeNull();
});

// ── courses granted without an online purchase (D-681) ───────────────────────

const RP = { course_code: 'RP 1', title: 'Luyện lại 6.5' };
const RP2 = { course_code: 'RP2', title: 'Luyện lại 7.0' };
const KLASS = { name: 'Lớp 7.0', teacher_name: null, course_title: null, repractice: [RP, RP2] };

it('?course= of a granted course: a class learner is not sent away and that course opens', async () => {
  search.value = 'course=RP2';
  mount(payload({ has_class: true, class: KLASS, repractice: [RP, RP2] }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).getByText('Luyện lại 7.0').closest('li')?.getAttribute('aria-current')).toBe('true');
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/RP2/lessons', undefined, expect.anything()));
  expect(await screen.findByRole('heading', { level: 2, name: 'Luyện lại 7.0' })).toBeTruthy();
  expect(docReplace).not.toHaveBeenCalled();
});

it.each(['', 'course=NOPE'])('a class learner with granted courses and "%s" still goes to the assigned work (FR-035)', async (query) => {
  search.value = query;
  mount(payload({ has_class: true, class: KLASS, repractice: [RP, RP2] }));
  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/course/assigned'));
  expect(screen.queryByRole('region', { name: 'Khoá của lớp' })).toBeNull();
});

// COURSE-TAB-BOUNCE-1 (mục 1029): the card "Các khoá và bài học" opens the page.
const NO_COURSE = 'Lớp của bạn chưa có khoá nào để xem ở đây. Bài giáo viên giao nằm ở thẻ Bài được giao.';

it('?view=all: a class learner stays, sees the class, one sentence for no course, and the shortcuts', async () => {
  search.value = 'view=all';
  mount(payload({ has_class: true, class: { ...KLASS, repractice: [] }, repractice: [] }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).getByText('Lớp 7.0')).toBeTruthy();
  expect(within(group).getByText(NO_COURSE)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Khoá online của bạn' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByRole('link', { name: /Từ vựng của bạn/ }).getAttribute('href')).toBe('/vocabulary/hub');
  expect(screen.getByRole('link', { name: 'Các khoá và bài học' }).getAttribute('href')).toBe('/course?view=all');
  expect(docReplace).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it('?view=all with granted courses: they are listed; picking one gives an address that survives a reload', async () => {
  search.value = 'view=all';
  const body = payload({ has_class: true, class: KLASS, repractice: [RP, RP2] });
  mount(body);
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).queryByText(NO_COURSE)).toBeNull();
  fireEvent.click(within(group).getByRole('button', { name: 'Xem bài học: Luyện lại 7.0' }));
  expect(replace).toHaveBeenCalledWith('/course?course=RP2', { scroll: false });
  cleanup();
  search.value = 'course=RP2';
  mount(body);
  await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(docReplace).not.toHaveBeenCalled();
});

it('?view=all: grants that could not be read say so, never "no course"', async () => {
  search.value = 'view=all';
  mount(payload({ has_class: true, class: { ...KLASS, repractice: [] }, repractice: [], degraded: ['online'] }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).getByText('Chưa tải được danh sách khoá.')).toBeTruthy();
  expect(within(group).queryByText(NO_COURSE)).toBeNull();
});

it.each(['view=x', 'view='])('?%s is no reason to stay (FR-035)', async (query) => {
  search.value = query;
  mount(payload({ has_class: true, class: KLASS, repractice: [RP, RP2] }));
  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/course/assigned'));
});

it('picking another granted course changes the lessons without loading the page again', async () => {
  search.value = 'course=RP2';
  const body = payload({ has_class: true, class: KLASS, repractice: [RP, RP2] });
  const view = mount(body);
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  fireEvent.click(within(group).getByRole('button', { name: 'Xem bài học: Luyện lại 6.5' }));
  expect(replace).toHaveBeenCalledWith('/course?course=RP%201', { scroll: false });
  search.value = 'course=RP+1';
  view.rerender(<CourseHubPage accountId="learner-1" />);
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/RP%201/lessons', undefined, expect.anything()));
  expect(getWith.mock.calls.filter(([path]) => path === '/api/student/course')).toHaveLength(1);
});

it.each([
  ['no online course', []],
  ['an online course too', [online('G1')]],
])('no class but granted courses, %s: the group is open, lists them and drops the invitation', async (_label, rows) => {
  mount(payload({ online: rows, has_online: rows.length > 0, repractice: [RP] }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).getByText('Bạn chưa vào lớp nào. Đây là các khoá bạn được cấp quyền học.')).toBeTruthy();
  expect(within(group).getByText('Luyện lại 6.5')).toBeTruthy();
  expect(within(group).queryByRole('button', { name: 'Khoá của lớp' })).toBeNull();
  expect(within(group).queryByRole('link')).toBeNull();
  expect(docReplace).not.toHaveBeenCalled();
});

it.each([
  ['with a class', { has_class: true, class: { ...KLASS, repractice: [] } }],
  ['without a class', {}],
])('a failed grant read %s says the course list did not load, never "no courses"', async (_label, over) => {
  mount(payload({ ...over, degraded: ['online'] }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).getByText('Chưa tải được danh sách khoá.')).toBeTruthy();
  expect(group.textContent).not.toContain('Đây là các khoá');
  expect(within(group).queryByRole('link')).toBeNull();
});

it('a failed class read keeps the granted courses usable', async () => {
  mount(payload({ repractice: [RP], degraded: ['class'] }));
  const group = await screen.findByRole('region', { name: 'Khoá của lớp' });
  expect(within(group).getByText('Luyện lại 6.5')).toBeTruthy();
  expect(within(group).getByText(/Phần này chưa tải được/)).toBeTruthy();
});

it('an expired online purchase does not close the same course granted for re-practice', async () => {
  search.value = 'course=G1';
  mount(payload({ online: [online('G1', { state: 'expired', days_left: null })], has_online: true,
    repractice: [{ course_code: 'G1', title: 'Luyện lại G1' }] }));
  expect(await screen.findByText('Bài 2. Thì quá khứ')).toBeTruthy();
  expect(screen.queryByText('Khoá đã hết hạn.')).toBeNull();
});

it('a payload from the server before D-681 still lists the class courses', () => {
  const course = normalizeCourse(payload({ has_class: true, class: KLASS }));
  expect(course?.granted.map((row) => row.code)).toEqual(['RP 1', 'RP2']);
});

it.each([
  ['Lớp 7.0', 'Lớp 7.0'], ['lớp tối', 'lớp tối'], ['Lớp 7.0'.normalize('NFD'), 'Lớp 7.0'.normalize('NFD')],
  ['A1', 'Lớp A1'], ['Lớpx', 'Lớp Lớpx'],
])('the class line never says "Lớp Lớp": %s', (name, line) => {
  expect(classMeta({ name, teacher: null, courseTitle: null })).toBe(line);
});

// ── page gate (flag) ──────────────────────────────────────────────────────────

it('flag off: replaces the URL with the stand-in page and never calls the Lộ trình API', async () => {
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  learnerMe.current = { status: 'ready', me: { id: 'learner-1', learner_v2_enabled: false } };
  render(<CoursePage />);
  await waitFor(() => expect(docReplace).toHaveBeenCalledWith('/course/assigned'));
  expect(replace).not.toHaveBeenCalled();
  expect(getWith).not.toHaveBeenCalled();
});

it('profile still loading: neither the page nor a redirect yet', async () => {
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  learnerMe.current = { status: 'loading', me: null };
  render(<CoursePage />);
  expect(screen.getByRole('status')).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
  expect(docReplace).not.toHaveBeenCalled();
  expect(getWith).not.toHaveBeenCalled();
});

it('flag on: the Lộ trình page loads for this account', async () => {
  learnerMe.current = { status: 'ready', me: { id: 'learner-1', learner_v2_enabled: true } };
  getWith = vi.fn(async () => payload());
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  render(<CoursePage />);
  expect(await screen.findByRole('region', { name: 'Khoá online của bạn' })).toBeTruthy();
  expect(replace).not.toHaveBeenCalled();
  expect(docReplace).not.toHaveBeenCalled();
});

it('opening Lộ trình signed out replaces the document with login without reading the course', () => {
  auth.status = 'signed-out';
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  render(<CoursePage />);

  expect(docReplace).toHaveBeenCalledExactlyOnceWith('/login');
  expect(replace).not.toHaveBeenCalled();
  expect(getWith).not.toHaveBeenCalled();
});

it('signing out in another tab removes the open learner page and sends this tab to login', async () => {
  learnerMe.current = { status: 'ready', me: { id: 'learner-1', learner_v2_enabled: true } };
  getWith = vi.fn(async () => payload());
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn() } });
  const view = render(<CoursePage />);
  expect(await screen.findByRole('region', { name: 'Khoá online của bạn' })).toBeTruthy();

  auth.status = 'signed-out';
  view.rerender(<CoursePage />);

  expect(screen.queryByRole('region', { name: 'Khoá online của bạn' })).toBeNull();
  expect(docReplace).toHaveBeenCalledExactlyOnceWith('/login');
  expect(replace).not.toHaveBeenCalled();
  expect(getWith).toHaveBeenCalledTimes(1);
});

it('D-150: ?product=<slug> opens the bought course over server selected; ?course= still wins; unmatched ?product= falls back to selected', async () => {
  const two = payload({
    online: [
      online('OLD', { product_slug: 'old-slug' }),
      online('NEW', { product_slug: 'new-slug' }),
    ],
    has_online: true,
    selected: 'OLD',
  });
  const hub = normalizeCourse(two)!;
  expect(selectedCourse(hub, null)).toBe('OLD');
  expect(selectedCourse(hub, null, 'new-slug')).toBe('NEW');
  expect(selectedCourse(hub, null, 'missing-slug')).toBe('OLD');
  expect(selectedCourse(hub, 'OLD', 'new-slug')).toBe('OLD');
  // Two products of one course are one row: the link of either opens that course.
  const merged = normalizeCourse({ has_class: false, selected: 'OLD', online: [
    { course_code: 'OLD', product_slug: 'old-slug', state: 'active', title: 'A' },
    { course_code: 'NEW', product_slug: 'new-slug', product_slugs: ['new-slug', 'new-long'], state: 'active', title: 'B' },
  ] })!;
  expect(selectedCourse(merged, null, 'new-long')).toBe('NEW');

  search.value = 'product=new-slug';
  mount(two);
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/NEW/lessons', undefined, expect.anything()));
  expect(getWith).not.toHaveBeenCalledWith('/api/course/OLD/lessons', undefined, expect.anything());
  cleanup();

  search.value = 'product=unknown-slug';
  mount(two);
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/OLD/lessons', undefined, expect.anything()));
  cleanup();

  search.value = 'course=OLD&product=new-slug';
  mount(two);
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/OLD/lessons', undefined, expect.anything()));
});

it('STAGE-HEADING-DEDUP-1: a stage title that already names the stage is not doubled', async () => {
  const lessons = { ...LESSONS, stages: [
    { ...LESSONS.stages[0], stage_no: 1, title: 'Chặng 1 · Nền tảng' },
    { stage_no: 2, title: 'Câu ghép', lessons: [
      { lesson_id: 'l3', lesson_code: 'b3', lesson_no: 3, title: 'Liên từ', kind: 'video', video_seconds: 300, has_practice: false, state: 'locked' },
    ] },
  ] };
  mount(payload({ online: [online('G1')], has_online: true, selected: 'G1' }), () => lessons);
  const block = await screen.findByRole('region', { name: 'Bài học của khoá' });
  expect(await within(block).findByRole('heading', { level: 3, name: 'Chặng 1 · Nền tảng' })).toBeTruthy();
  expect(within(block).getByRole('heading', { level: 3, name: 'Chặng 2 · Câu ghép' })).toBeTruthy();
  expect(block.textContent).not.toContain('Chặng 1 · Chặng 1');
});

// COURSE-RENEW-PENDING-ORDER-1 (D-436): one renewal action per row; an open
// order wins over can_renew, active or expired, and never sits next to
// "Đăng ký lại". Intentional copy change: the lesson block of an expired
// course says only "Khoá đã hết hạn." (the action lives on the row above).
it('renewal branches on /course: (a) open order, (b) can renew, (c) closed', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload({
    online: [
      online('ACT', { renew_order_code: 'AVER-ACT234' }),
      online('ORD', { state: 'expired', days_left: null, can_renew: true, renew_order_code: 'AVER-ABC234' }),
      online('REN', { state: 'expired', days_left: null, can_renew: true }),
      online('CLO', { state: 'expired', days_left: null, can_renew: false }),
    ],
    has_online: true, selected: 'ACT',
  }));
  const group = await screen.findByRole('region', { name: 'Khoá online của bạn' });
  const row = (code: string) => within(group).getByText(`Khoá ${code}`).closest('li') as HTMLElement;

  for (const [code, order] of [['ACT', 'AVER-ACT234'], ['ORD', 'AVER-ABC234']]) {
    expect(within(row(code)).getByText('Đơn gia hạn của bạn đang được xử lý.')).toBeTruthy();
    expect(within(row(code)).getByRole('link', { name: 'Xem đơn' }).getAttribute('href')).toBe(`/enroll/${order}`);
    expect(within(row(code)).queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
    expect(within(row(code)).queryByText('Đăng ký lại để học tiếp từ bài đang dở.')).toBeNull();
  }
  expect(within(row('REN')).getByText('Đăng ký lại để học tiếp từ bài đang dở.')).toBeTruthy();
  expect(within(row('REN')).getByRole('link', { name: 'Đăng ký lại' }).getAttribute('href')).toBe('/courses/ren/enroll');
  expect(within(row('REN')).queryByRole('link', { name: 'Xem đơn' })).toBeNull();
  expect(within(row('CLO')).getByText('Khoá này hiện chưa mở đăng ký lại.')).toBeTruthy();
  expect(within(row('CLO')).queryByRole('link', { name: /Đăng ký lại|Xem đơn/ })).toBeNull();
});

// COURSE-PICK-JUMP-1 (item 602, D-712).
const THREE = () => payload({ online: [online('G1'), online('G2'), online('G3')], has_online: true, selected: 'G1' });
/** jsdom has no layout: the lesson title sits at `top`, everything else at 0. */
function layout(top: number) {
  const scrolls: string[] = [];
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
    return { top: this.tagName === 'H2' ? top : 0 } as DOMRect;
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement) { scrolls.push(this.textContent ?? ''); } });
  return scrolls;
}
const lessonTitle = (name: string) => within(screen.getByRole('region', { name: 'Bài học của khoá' })).getByRole('heading', { level: 2, name });
const lessonsRead = () => screen.findByText('Bài 2. Thì quá khứ');
afterEach(() => { vi.restoreAllMocks(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); window.history.replaceState(null, '', '/'); });

it('each "Xem bài học" is named after its course; the visible words stay', async () => {
  mount(THREE());
  const buttons = await screen.findAllByRole('button', { name: /^Xem bài học/ });
  expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Xem bài học: Khoá G2', 'Xem bài học: Khoá G3']);
  expect(buttons.map((b) => b.textContent)).toEqual(['Xem bài học', 'Xem bài học']);
});

it.each([
  ['below half the window: the lessons are brought up', 700, ['Khoá G2']],
  ['in the upper half: the page stays put', 257, []],
  ['above the window: the lessons are brought back', -40, ['Khoá G2']],
])('a pressed course gets the focus on its lesson title, %s', async (_label, top, scrolled) => {
  const scrolls = layout(top);
  const view = mount(THREE());
  await lessonsRead();
  fireEvent.click(screen.getByRole('button', { name: 'Xem bài học: Khoá G2' }));
  search.value = 'course=G2';
  view.rerender(<CourseHubPage accountId="learner-1" />);
  expect(document.activeElement).toBe(lessonTitle('Khoá G2'));
  expect(scrolls).toEqual(scrolled);
});

it('two quick presses end on the later course, once', async () => {
  const scrolls = layout(700);
  const view = mount(THREE());
  await lessonsRead();
  fireEvent.click(screen.getByRole('button', { name: 'Xem bài học: Khoá G2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Xem bài học: Khoá G3' }));
  search.value = 'course=G2';
  view.rerender(<CourseHubPage accountId="learner-1" />);
  expect(document.activeElement).not.toBe(lessonTitle('Khoá G2'));
  search.value = 'course=G3';
  view.rerender(<CourseHubPage accountId="learner-1" />);
  expect(document.activeElement).toBe(lessonTitle('Khoá G3'));
  expect(scrolls).toEqual(['Khoá G3']);
});

it('a load with only ?course=, and a course that changes without a press, take neither focus nor scroll', async () => {
  const scrolls = layout(700);
  search.value = 'course=G2';
  const view = mount(THREE());
  await lessonsRead();
  search.value = 'course=G3';
  view.rerender(<CourseHubPage accountId="learner-1" />);
  await lessonsRead();
  expect(lessonTitle('Khoá G3')).toBeTruthy();
  expect(document.activeElement).toBe(document.body);
  expect(scrolls).toEqual([]);
});

it('#bai-hoc goes to the lessons once and leaves the address', async () => {
  const scrolls = layout(700);
  search.value = 'course=G2';
  window.history.replaceState(null, '', '/course?course=G2#bai-hoc');
  const view = mount(THREE());
  await waitFor(() => expect(document.activeElement).toBe(lessonTitle('Khoá G2')));
  expect(window.location.pathname + window.location.search + window.location.hash).toBe('/course?course=G2');
  view.rerender(<CourseHubPage accountId="learner-1" />);
  expect(scrolls).toEqual(['Khoá G2']);
});

it.each([['an unknown course', THREE()], ['no course at all', payload()]])('#bai-hoc with %s: the hash goes, nothing jumps', async (_label, body) => {
  const scrolls = layout(700);
  search.value = 'course=NOPE';
  window.history.replaceState(null, '', '/course?course=NOPE#bai-hoc');
  mount(body);
  await waitFor(() => expect(window.location.hash).toBe(''));
  expect(window.location.search).toBe('?course=NOPE');
  expect(document.activeElement).toBe(document.body);
  expect(scrolls).toEqual([]);
});

it('future-only online course skips fetching lessons and avoids 403 error copy (611)', async () => {
  const futureStart = new Date(Date.now() + 7 * 86_400_000).toISOString();
  mount(
    payload({
      has_online: true,
      selected: 'FUT',
      online: [online('FUT', { starts_at: futureStart, days_left: null, credits_left: null })],
    }),
    () => httpError(403, 'not_started'),
  );
  await screen.findByText('Khoá FUT');
  expect(getWith.mock.calls.some(([path]) => String(path).includes('/lessons'))).toBe(false);
  expect(screen.queryByText('Chưa tải được bài học')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('an online term that has not started does not close a course the class already grants', async () => {
  search.value = 'course=RP2';
  mount(payload({
    online: [online('RP2', { starts_at: '2099-01-01T00:00:00Z', days_left: null })], has_online: true,
    has_class: true, class: KLASS, repractice: [RP2],
  }));
  await waitFor(() => expect(getWith).toHaveBeenCalledWith('/api/course/RP2/lessons', undefined, expect.anything()));
});

it('#bai-hoc on a course that has not opened: no lessons are asked for and the hash goes', async () => {
  search.value = 'course=G2';
  window.history.replaceState(null, '', '/course?course=G2#bai-hoc');
  mount(payload({ online: [online('G2', { starts_at: '2099-01-01T00:00:00Z', days_left: null })], has_online: true, selected: 'G2' }));
  await waitFor(() => expect(window.location.hash).toBe(''));
  expect(getWith).not.toHaveBeenCalledWith('/api/course/G2/lessons', undefined, expect.anything());
});

// TODAY-COURSE-BLOCK-RETRY-1 (item 696): "Thử lại" in a failed block.
const A1_CLASS = { has_class: true, class: { name: 'A1', teacher_name: 'Cô Lan', course_title: null, repractice: [] } };
const retryButton = (name: string) => screen.getByRole('button', { name: `Thử lại ${name}` });
const pageReads = () => getWith.mock.calls.filter(([path]) => path === '/api/student/course').length;
const lessonReads = () => getWith.mock.calls.filter(([path]) => String(path).endsWith('/lessons')).length;
/** The next page read waits for `answer()`. */
function hold(body: unknown) {
  let answer: () => void = () => {};
  const gate = new Promise<void>((resolve) => { answer = resolve; });
  const reads = getWith.getMockImplementation()!;
  let held = false;
  // Only the page read is held: the lessons request can still be on its way out
  // when the test gets here, and it must not take this answer.
  getWith.mockImplementation(async (path: string) => {
    if (held || path !== '/api/student/course') return reads(path);
    held = true;
    await gate;
    if (body instanceof Error) throw body;
    return body;
  });
  return () => act(async () => { answer(); await gate; await new Promise((r) => setTimeout(r, 0)); });
}

it('696: a retry brings the class in; the lessons on screen stay and are not read again', async () => {
  mount(payload({ online: [online('G1')], selected: 'G1', degraded: ['class'] }));
  await screen.findByText('Bài 1. Thì hiện tại');
  const answer = hold(payload({ online: [online('G1')], selected: 'G1', ...A1_CLASS }));
  const button = retryButton('Khoá của lớp');
  button.focus();
  act(() => { button.click(); button.click(); });
  expect(screen.getByRole('button', { name: 'Đang tải Khoá của lớp' })).toBe(button);
  expect(screen.getByText('Bài 1. Thì hiện tại')).toBeTruthy();
  await answer();
  expect(screen.getByText('Lớp A1 · giáo viên Cô Lan')).toBeTruthy();
  expect(screen.getByText('Bài 1. Thì hiện tại')).toBeTruthy();
  expect([pageReads(), lessonReads()]).toEqual([2, 1]);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Khoá của lớp' }));
});

it('696: a block that was fine stays when the new read fails on it, without offering an owned course', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload({ online: [online('G1')], selected: 'G1', degraded: ['class'] }));
  await screen.findByText('Bài 1. Thì hiện tại');
  // The catalogue still lists G1: the server could not read what is owned.
  const answer = hold(payload({ ...A1_CLASS, degraded: ['online'],
    other_products: [{ slug: 'g1', title: 'Khoá G1 bán', status: 'open' }] }));
  fireEvent.click(retryButton('Khoá của lớp'));
  await answer();
  expect(screen.getByText('Lớp A1 · giáo viên Cô Lan')).toBeTruthy();
  const group = screen.getByRole('region', { name: 'Khoá online của bạn' });
  expect(within(group).getByText('Khoá G1')).toBeTruthy();
  expect(within(group).queryByText('Khoá G1 bán')).toBeNull();
  expect(screen.getByText('Bài 1. Thì hiện tại')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Thử lại/ })).toBeNull();
  expect(docReplace).not.toHaveBeenCalled();
});

it('696: a catalogue kept from before the owned courses were read does not offer them', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload({ degraded: ['online'], other_products: [
    { slug: 'g1', title: 'Khoá G1 bán', status: 'open' }, { slug: 'g2', title: 'Khoá G2 bán', status: 'open' }] }));
  await screen.findByRole('region', { name: 'Khoá online của bạn' });
  const answer = hold(payload({ online: [online('G1')], selected: 'G1', degraded: ['other_products'] }));
  fireEvent.click(retryButton('Khoá online của bạn'));
  await answer();
  const group = screen.getByRole('region', { name: 'Khoá online của bạn' });
  expect(within(group).getByText('Khoá G1')).toBeTruthy();
  expect(within(group).queryByText('Khoá G1 bán')).toBeNull();
  expect(within(group).getByText('Khoá G2 bán')).toBeTruthy();
});

it('696: a catalogue read again is kept when the owned courses fail on that read', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mount(payload({ online: [online('G1')], selected: 'G1', degraded: ['class', 'other_products'] }));
  await screen.findByText('Khoá G1');
  const answer = hold(payload({ degraded: ['online'], other_products: [
    { slug: 'g1', title: 'Khoá G1 bán', status: 'open' }, { slug: 'g2', title: 'Khoá G2 bán', status: 'open' }] }));
  fireEvent.click(retryButton('Khoá của lớp'));
  await answer();
  const group = screen.getByRole('region', { name: 'Khoá online của bạn' });
  expect(within(group).getByText('Khoá G1')).toBeTruthy();
  expect(within(group).getByText('Khoá G2 bán')).toBeTruthy();
  expect(within(group).queryByText('Khoá G1 bán')).toBeNull();
});

it('696: a failed retry keeps the page and the block, and says so', async () => {
  mount(payload({ online: [online('G1')], selected: 'G1', degraded: ['class'] }));
  await screen.findByText('Bài 1. Thì hiện tại');
  const answer = hold(httpError(500));
  retryButton('Khoá của lớp').focus();
  fireEvent.click(retryButton('Khoá của lớp'));
  await answer();
  expect(screen.getByText('Vẫn chưa tải được. Bạn thử lại sau ít phút.')).toBeTruthy();
  expect(screen.getByText('Bài 1. Thì hiện tại')).toBeTruthy();
  expect(document.activeElement).toBe(retryButton('Khoá của lớp'));
});

it('696: a retry that finds a class learner with no online course goes on to the assigned work', async () => {
  mount(payload({ ...A1_CLASS, degraded: ['online'] }));
  await screen.findByRole('region', { name: 'Khoá online của bạn' });
  const answer = hold(payload(A1_CLASS));
  fireEvent.click(retryButton('Khoá online của bạn'));
  await answer();
  expect(docReplace).toHaveBeenCalledWith('/course/assigned');
});

it('696: both blocks failed: one request, and an account change drops its late answer', async () => {
  const view = mount(payload({ degraded: ['online', 'class'] }));
  await screen.findByRole('region', { name: 'Khoá online của bạn' });
  const answer = hold(payload({ online: [online('G1')], selected: 'G1' }));
  fireEvent.click(retryButton('Khoá online của bạn'));
  expect(screen.getAllByRole('button', { name: /^Đang tải/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Đang tải Khoá của lớp' }));
  await waitFor(() => expect(pageReads()).toBe(2));
  view.rerender(<CourseHubPage accountId="learner-2" />);
  await screen.findByRole('region', { name: 'Khoá online của bạn' });
  await answer();
  expect(screen.queryByText('Khoá G1')).toBeNull();
  expect(retryButton('Khoá online của bạn').getAttribute('aria-disabled')).toBeNull();
});

it('696 + 611: a kept catalogue leaves out every product of an owned course', () => {
  const read = (body: object) => normalizeCourse({ has_class: false, online: [], ...body })!;
  const shown = read({ degraded: ['online'], other_products: [
    { slug: 'g1-old', title: 'G1 cũ', status: 'open' },
    { slug: 'g1-new', title: 'G1 mới', status: 'open' },
    { slug: 'g2', title: 'G2', status: 'open' },
  ] });
  const fresh = read({ degraded: ['other_products'], online: [
    { course_code: 'G1', product_slug: 'g1-new', product_slugs: ['g1-new', 'g1-old'], state: 'active', title: 'G1' },
  ] });
  expect(mergeCourse(shown, fresh).others.map((row) => row.slug)).toEqual(['g2']);
});
