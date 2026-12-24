// COURSELESSON-0064 FR-049 (sheet BaiHocThu): the preview lesson page for a guest. Cases: title, stage and
// safe Markdown text; the video plays only when the API says so and nothing is ever saved; a way on to the
// course page; a signed-in learner who already has the course is sent to the lesson page, and a failed or
// foreign link read keeps the preview.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ current: { status: 'signed-out', user: null } as { status: string; user: { id: string } | null } }));
const href = vi.hoisted(() => ({ read: vi.fn() }));
const siteInfo = vi.hoisted(() => ({ getSiteInfo: vi.fn() }));
const commerceApi = vi.hoisted(() => ({ getPreviewLesson: vi.fn(), getCourse: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.current }));
vi.mock('@/lib/commerce-client', () => ({ fetchPreviewLearnerHref: href.read }));
vi.mock('@/lib/commerce-api', () => commerceApi);
vi.mock('@/lib/site-info', () => siteInfo);

import PreviewLessonPage, { generateMetadata } from '@/app/(public-commerce)/courses/[slug]/preview/[lessonCode]/page';
import { PreviewPage } from '@/app/(public-commerce)/courses/[slug]/preview/[lessonCode]/preview-page';
import { courseRowLabel } from '@/lib/commerce-model.mjs';
import type { CourseDetail, PreviewLesson } from '@/lib/commerce-types';
import { normalizeSiteInfo } from '@/lib/site-info-model.mjs';
import openCourse from '../fixtures/commerce/course-detail-open.json';

const OPEN_COURSE = openCourse as unknown as CourseDetail;

const BODY = '## Mở đầu\nĐoạn một.\n\n<script>window.pwned=1</script>\n';
const LESSON: PreviewLesson = {
  title: 'Thì quá khứ', stage: { stage_no: 2, title: 'Câu đơn' }, body_md: BODY,
  video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true },
};

const replace = vi.fn();
beforeEach(() => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  auth.current = { status: 'signed-out', user: null };
  href.read.mockReset();
  commerceApi.getPreviewLesson.mockReset();
  commerceApi.getCourse.mockReset();
  siteInfo.getSiteInfo.mockReset().mockResolvedValue(normalizeSiteInfo(null));
  replace.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, replace, origin: 'http://localhost' } });
  Object.defineProperty(window, 'api', { configurable: true, value: { patchWith: vi.fn(), patch: vi.fn(), getWith: vi.fn() } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const mount = (lesson: PreviewLesson = LESSON, course: CourseDetail | null = null) => (
  render(<PreviewPage slug="khoa-a" lessonCode="B02" lesson={lesson} course={course} />)
);

it('draws the preview: title, stage, safe text and one way on to the course page', () => {
  mount();
  expect(screen.getByRole('heading', { level: 1, name: 'Thì quá khứ' })).toBeTruthy();
  expect(screen.getByText('Chặng 2 · Câu đơn')).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: 'Mở đầu' })).toBeTruthy();
  expect(document.querySelector('script')).toBeNull();
  const link = screen.getByRole('link', { name: 'Xem khoá học' });
  expect(link.getAttribute('href')).toMatch(/^\/courses(\/khoa-a)?$/);
  const frame = document.querySelector('iframe');
  expect(frame?.getAttribute('src')).toContain('youtube-nocookie.com/embed/dQw4w9WgXcQ');
  expect(frame?.getAttribute('src')).not.toContain('autoplay'); // never auto-plays
  expect((window as unknown as { api: { patchWith: ReturnType<typeof vi.fn> } }).api.patchWith).not.toHaveBeenCalled(); // nothing saved for a guest
});

it('a video the API does not release says "Video chưa sẵn sàng" and has no iframe or save', () => {
  mount({ ...LESSON, video: { source: 'private_host', ref: null, seconds: 60, available: false } });
  expect(screen.getByText('Video chưa sẵn sàng')).toBeTruthy();
  expect(document.querySelector('iframe')).toBeNull();
  expect((window as unknown as { api: { patchWith: ReturnType<typeof vi.fn> } }).api.patchWith).not.toHaveBeenCalled();
});

it('a lesson without video or text still draws (no empty box)', () => {
  mount({ ...LESSON, video: null, body_md: null });
  expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
  expect(document.querySelector('article')).toBeNull();
});

it('a guest triggers no session read', () => {
  mount();
  expect(href.read).not.toHaveBeenCalled();
});

it('a signed-in learner who already has the course is sent to the lesson page', async () => {
  auth.current = { status: 'signed-in', user: { id: 'u1' } };
  href.read.mockResolvedValue('/course/learn/IELTS-6/B02');
  mount();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/course/learn/IELTS-6/B02'));
  expect(href.read).toHaveBeenCalledWith('khoa-a', 'B02');
});

it('a signed-in visitor without the course, or a failed read, keeps the preview', async () => {
  auth.current = { status: 'signed-in', user: { id: 'u1' } };
  href.read.mockResolvedValueOnce(null);
  const view = mount();
  await waitFor(() => expect(href.read).toHaveBeenCalledTimes(1));
  view.unmount();
  href.read.mockRejectedValueOnce(new Error('down'));
  mount();
  await waitFor(() => expect(href.read).toHaveBeenCalledTimes(2));
  expect(replace).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { level: 1, name: 'Thì quá khứ' })).toBeTruthy();
});

it('D-287: guest on open course sees primary enroll CTA with price + login->enroll href, secondary "Xem khoá học", and course title in breadcrumb', () => {
  mount(LESSON, OPEN_COURSE);
  const crumb = within(screen.getByRole('navigation', { name: 'Vị trí trang' }));
  expect(crumb.getByRole('link', { name: OPEN_COURSE.title }).getAttribute('href')).toBe('/courses/khoa-a');
  expect(crumb.queryByText('Khoá học này')).toBeNull();

  const cta = within(screen.getByRole('complementary', { name: 'Học tiếp khoá này' }));
  const enrollLink = cta.getByRole('link', { name: 'Đăng ký khoá này · 1.200.000 đ' });
  expect(enrollLink.getAttribute('href')).toBe('/login?next=%2Fcourses%2Fkhoa-a%2Fenroll');
  expect(cta.getByRole('link', { name: 'Xem khoá học' }).getAttribute('href')).toBe('/courses/khoa-a');
});

it('D-287: signed-in or loading auth on open course hides enroll CTA and keeps primary "Xem khoá học" + course title breadcrumb', async () => {
  auth.current = { status: 'initial-loading', user: null };
  const view = mount(LESSON, OPEN_COURSE);
  expect(screen.queryByRole('link', { name: /Đăng ký khoá này/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'Xem khoá học' }).getAttribute('href')).toBe('/courses/khoa-a');
  expect(within(screen.getByRole('navigation', { name: 'Vị trí trang' })).getByRole('link', { name: OPEN_COURSE.title })).toBeTruthy();

  auth.current = { status: 'signed-in', user: { id: 'u1' } };
  href.read.mockResolvedValueOnce(null);
  view.rerender(<PreviewPage slug="khoa-a" lessonCode="B02" lesson={LESSON} course={OPEN_COURSE} />);
  await waitFor(() => expect(href.read).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('link', { name: /Đăng ký khoá này/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'Xem khoá học' }).getAttribute('href')).toBe('/courses/khoa-a');
});

it.each(['coming_soon', 'closed'] as const)('D-287: non-open course (%s) shows exact courseRowLabel, keeps "Xem khoá học", and renders no enroll button or OpenAlertToggle', (courseStatus) => {
  const nonOpen: CourseDetail = {
    ...OPEN_COURSE,
    status: courseStatus,
    tuition_vnd: courseStatus === 'coming_soon' ? null : OPEN_COURSE.tuition_vnd,
  };
  mount(LESSON, nonOpen);
  const cta = within(screen.getByRole('complementary', { name: 'Học tiếp khoá này' }));
  const expectedLabel = courseRowLabel({ status: courseStatus, viewer: null });
  expect(cta.getByText(expectedLabel)).toBeTruthy();
  expect(cta.queryByRole('link', { name: /Đăng ký khoá này/ })).toBeNull();
  expect(screen.queryByText(/Báo cho tôi khi mở/)).toBeNull();
  expect(cta.getByRole('link', { name: 'Xem khoá học' }).getAttribute('href')).toBe('/courses/khoa-a');
});

it('D-287: server PreviewLessonPage catches getCourse 5xx/null (stays 200 with legacy CTA & breadcrumb) and generateMetadata never calls getCourse', async () => {
  commerceApi.getPreviewLesson.mockResolvedValue(LESSON);

  // 1) generateMetadata never calls getCourse
  const meta = await generateMetadata({ params: Promise.resolve({ slug: 'khoa-a', lessonCode: 'B02' }) });
  expect(meta.title).toBe('Thì quá khứ — Học thử — Aver Learning');
  expect(commerceApi.getCourse).not.toHaveBeenCalled();

  // 2) getCourse 5xx -> page stays 200, breadcrumb falls back to "Khoá học này", legacy "Xem khoá học" CTA
  commerceApi.getCourse.mockRejectedValueOnce(new Error('backend 503 for /api/courses/khoa-a'));
  const fallbackEl = await PreviewLessonPage({ params: Promise.resolve({ slug: 'khoa-a', lessonCode: 'B02' }) });
  render(fallbackEl);
  expect(within(screen.getByRole('navigation', { name: 'Vị trí trang' })).getByRole('link', { name: 'Khoá học này' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký khoá này/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'Xem khoá học' }).getAttribute('href')).toBe('/courses/khoa-a');
  cleanup();

  // 3) getCourse null (404) -> does NOT call notFound(), keeps legacy CTA
  commerceApi.getCourse.mockResolvedValueOnce(null);
  const nullEl = await PreviewLessonPage({ params: Promise.resolve({ slug: 'khoa-a', lessonCode: 'B02' }) });
  render(nullEl);
  expect(within(screen.getByRole('navigation', { name: 'Vị trí trang' })).getByRole('link', { name: 'Khoá học này' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký khoá này/ })).toBeNull();
  cleanup();

  // 4) getCourse open course -> renders course title breadcrumb + guest enroll CTA
  commerceApi.getCourse.mockResolvedValueOnce(OPEN_COURSE);
  const okEl = await PreviewLessonPage({ params: Promise.resolve({ slug: 'khoa-a', lessonCode: 'B02' }) });
  render(okEl);
  expect(within(screen.getByRole('navigation', { name: 'Vị trí trang' })).getByRole('link', { name: OPEN_COURSE.title })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đăng ký khoá này · 1.200.000 đ' }).getAttribute('href')).toBe('/login?next=%2Fcourses%2Fkhoa-a%2Fenroll');
});

const mountServerPage = async (course: CourseDetail) => {
  commerceApi.getPreviewLesson.mockResolvedValue(LESSON);
  commerceApi.getCourse.mockResolvedValue(course);
  render(await PreviewLessonPage({ params: Promise.resolve({ slug: 'khoa-a', lessonCode: 'B02' }) }));
  return within(screen.getByRole('complementary', { name: 'Học tiếp khoá này' }));
};

it('SALES-CROSS-PR-LEFTOVERS-1: orders paused hides the enroll button, says so, and leaves "Xem khoá học"', async () => {
  siteInfo.getSiteInfo.mockResolvedValue(normalizeSiteInfo({ orders_open: false }));
  const cta = await mountServerPage(OPEN_COURSE);
  expect(cta.getByText('Tạm dừng nhận đơn')).toBeTruthy();
  expect(cta.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['Xem khoá học', '/courses/khoa-a']]);
});

it.each([
  ['orders open', () => Promise.resolve(normalizeSiteInfo({ orders_open: true }))],
  ['not known', () => Promise.resolve(normalizeSiteInfo({}))],
  ['a failed site-info read', () => Promise.reject(new Error('site-info down'))],
])('SALES-CROSS-PR-LEFTOVERS-1: %s keeps the enroll button', async (_name, read) => {
  siteInfo.getSiteInfo.mockImplementation(read);
  const cta = await mountServerPage(OPEN_COURSE);
  expect(cta.getByRole('link', { name: 'Đăng ký khoá này · 1.200.000 đ' })).toBeTruthy();
  expect(cta.queryByText('Tạm dừng nhận đơn')).toBeNull();
});

it.each(['coming_soon', 'closed'] as const)('SALES-CROSS-PR-LEFTOVERS-1: a %s course keeps its own label while orders are paused', async (courseStatus) => {
  siteInfo.getSiteInfo.mockResolvedValue(normalizeSiteInfo({ orders_open: false }));
  const cta = await mountServerPage({ ...OPEN_COURSE, status: courseStatus });
  expect(cta.getByText(courseRowLabel({ status: courseStatus, viewer: null }))).toBeTruthy();
  expect(cta.queryByText('Tạm dừng nhận đơn')).toBeNull();
});

it('STAGE-HEADING-DEDUP-1: a stage title that already names the stage is not doubled; no title, no stage line', () => {
  const view = mount({ ...LESSON, stage: { stage_no: 1, title: 'Chặng 1 · Nền tảng' } });
  expect(screen.getByText('Chặng 1 · Nền tảng')).toBeTruthy();
  expect(document.body.textContent).not.toContain('Chặng 1 · Chặng 1');
  view.unmount();
  mount({ ...LESSON, stage: { stage_no: 1, title: null } });
  expect(screen.queryByText(/Chặng 1/)).toBeNull();
});
