// PUBLICSITE-0059 T05 — `/courses/[slug]` body (FR-007, 008, 022, 024, 025, 028).
// Fixtures are fake (tests/fixtures/commerce); nothing here calls a backend.
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CoursePage } from '@/app/(public-commerce)/courses/[slug]/course-page';
import type { CourseDetail } from '@/lib/commerce-types';

import openCourse from '../fixtures/commerce/course-detail-open.json';
import bareCourse from '../fixtures/commerce/course-detail-bare.json';

const auth = vi.hoisted(() => ({ status: 'signed-out' as 'signed-in' | 'signed-out' | 'initial-loading', id: 'learner-a' }));
const siteInfoMock = vi.hoisted(() => ({ fn: vi.fn() }));
const getCourseMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: auth.status === 'signed-in' ? { id: auth.id } : null }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: siteInfoMock.fn }));
vi.mock('@/lib/commerce-api', () => ({ getCourse: getCourseMock.fn }));

import CourseSlugPage from '@/app/(public-commerce)/courses/[slug]/page';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

const OPEN = openCourse as unknown as CourseDetail;
const BARE = bareCourse as unknown as CourseDetail;

function viewer(course: CourseDetail, patch: Partial<CourseDetail['viewer']>, extra: Partial<CourseDetail> = {}): CourseDetail {
  return { ...course, ...extra, viewer: { ...course.viewer, ...patch } };
}

let calls: string[];
let detail: Record<string, unknown>;
let mine: Record<string, unknown>;
let openAlertsAnswer: unknown;
let openAlertsHold: Promise<void> | null;
let openAlertsGetCount: number;
let detailHolds: Record<string, Promise<void>>;
let detailRequests: [string, unknown][];

beforeEach(() => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  calls = [];
  detail = {};
  mine = {};
  openAlertsAnswer = { slugs: [] };
  openAlertsHold = null;
  openAlertsGetCount = 0;
  detailHolds = {};
  detailRequests = [];
  auth.status = 'signed-out';
  auth.id = 'learner-a';
  Object.assign(window, { api: {
    getWith: async (path: string, _headers: unknown, options: unknown) => {
      const who = auth.id;
      calls.push(`GET ${path}`);
      if (path === '/api/me/open-alerts') {
        openAlertsGetCount += 1;
        if (openAlertsHold) await openAlertsHold;
        if (openAlertsAnswer instanceof Error) throw openAlertsAnswer;
        return openAlertsAnswer;
      }
      if (path === '/api/me/courses') return mine[who] ?? { items: [], content_visible_until: null };
      detailRequests.push([who, options]);
      if (detailHolds[who]) await detailHolds[who];
      const answer = detail[who] ?? OPEN;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } });
  window.history.replaceState(null, '', '/courses/khoa-a');
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

const panel = () => within(screen.getByRole('complementary', { name: 'Đăng ký khoá học' }));

it('guest, open course: one primary "Đăng ký khoá này" through login, the fee, and the three FR-024 points', () => {
  render(<CoursePage course={OPEN} />);
  expect(panel().getByText('Đang mở đăng ký')).toBeTruthy();
  expect(panel().getByText('1.200.000 đ')).toBeTruthy();
  const enrol = panel().getByRole('link', { name: 'Đăng ký khoá này' });
  expect(enrol.getAttribute('href')).toBe('/login?next=%2Fcourses%2Fkhoa-a%2Fenroll');
  const get = within(panel().getByRole('heading', { name: 'Đăng ký khoá này bạn có gì' }).parentElement as HTMLElement);
  const points = get.getAllByRole('listitem');
  expect(points).toHaveLength(3);
  expect(points[1].textContent).toMatch(/40 lượt chấm AI, Writing và Speaking của khoá này dùng chung lượt/);
  expect(points[1].textContent).toContain('(Dùng trong 180 ngày kể từ ngày mở khoá)');
  expect(points[2].textContent).toMatch(/toàn bộ lượt chưa dùng/);
  expect(points[2].textContent).toMatch(/60 ngày/);
  expect(document.body.textContent).not.toContain('hạn dùng:');
  expect(calls).toEqual([]);
});

it('D-101: renders accurate credit-scope copy across single-skill, 0-credit, and empty-features courses while preserving 3 WhatYouGet points', () => {
  // Single skill (Writing) -> chỉ dùng cho Writing, no duplicate "hạn dùng:"
  render(<CoursePage course={{ ...OPEN, features: ['writing'], credits_expire_note: 'Dùng trong 180 ngày kể từ ngày mở khoá' }} />);
  let points = within(panel().getByRole('heading', { name: 'Đăng ký khoá này bạn có gì' }).parentElement as HTMLElement).getAllByRole('listitem');
  expect(points).toHaveLength(3);
  expect(points[1].textContent).toBe('40 lượt chấm AI, chỉ dùng cho Writing (Dùng trong 180 ngày kể từ ngày mở khoá).');
  const creditSection = screen.getByRole('heading', { name: 'Lượt chấm AI dùng vào đâu' }).parentElement as HTMLElement;
  expect(creditSection.textContent).toContain('chỉ dùng cho Writing');
  expect(creditSection.textContent).toContain('(Dùng trong 180 ngày kể từ ngày mở khoá)');
  expect(document.body.textContent).not.toContain('hạn dùng:');

  // 0 credits -> never claims shared Writing+Speaking pool, keeps 3 FR-024 points
  cleanup();
  render(<CoursePage course={{ ...OPEN, ai_credits: 0, features: ['reading', 'grammar'] }} />);
  points = within(panel().getByRole('heading', { name: 'Đăng ký khoá này bạn có gì' }).parentElement as HTMLElement).getAllByRole('listitem');
  expect(points).toHaveLength(3);
  expect(points[1].textContent).toBe('Khoá này không kèm lượt chấm AI; bài tập tự chấm vẫn dùng được.');
  expect(screen.queryByRole('heading', { name: 'Lượt chấm AI dùng vào đâu' })).toBeNull();

  // Missing/empty features with credits -> does not assert Writing or Speaking
  cleanup();
  render(<CoursePage course={{ ...OPEN, features: [] }} />);
  points = within(panel().getByRole('heading', { name: 'Đăng ký khoá này bạn có gì' }).parentElement as HTMLElement).getAllByRole('listitem');
  expect(points).toHaveLength(3);
  expect(points[1].textContent).toBe('40 lượt chấm AI (Dùng trong 180 ngày kể từ ngày mở khoá).');
  expect(points[1].textContent).not.toMatch(/Writing|Speaking/);
});

it('guest: chapters 1 and 2 open, buttons toggle with aria-expanded, only "Học thử" lessons are links', () => {
  render(<CoursePage course={OPEN} />);
  // COURSE-PAGE-CHAPTER-DEDUP-1: the fixture has no stage number (an older
  // backend), so the heading is the title as given, no "Chương N ·" from the index.
  const one = screen.getByRole('button', { name: /^Chương 1 \(giả\)/ });
  const two = screen.getByRole('button', { name: /^Chương 2 \(giả\)/ });
  expect(one.getAttribute('aria-expanded')).toBe('true');
  expect(two.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('link', { name: 'Bài 1.1' }).getAttribute('href')).toBe('/course/lesson/gia-1-1');
  expect(screen.queryByRole('link', { name: 'Bài 1.2' })).toBeNull();
  expect(screen.getByText('Bài 1.2')).toBeTruthy();
  fireEvent.click(one);
  expect(one.getAttribute('aria-expanded')).toBe('false');
  expect(document.getElementById(one.getAttribute('aria-controls') as string)?.hidden).toBe(true);
  // A native <button>: Enter and Space toggle it from the keyboard.
  expect(one.tagName).toBe('BUTTON');
});

it('chapter headings use the stage number once and never the list index', () => {
  const lessons = OPEN.chapters?.[0]?.lessons ?? [];
  const chapters = [
    { no: 1, title: 'Chặng 1 · Nền tảng', lessons },
    { no: 3, title: 'Nền tảng', lessons },
    { title: 'Luyện đề', lessons },
  ];
  render(<CoursePage course={{ ...OPEN, chapters }} />);
  const heads = screen.getAllByRole('heading', { level: 3 })
    .map((h) => h.querySelector('button span')?.textContent);
  expect(heads.slice(0, 3)).toEqual(['Chặng 1 · Nền tảng', 'Chặng 3 · Nền tảng', 'Luyện đề']);
  expect(screen.queryByText(/Chương \d/)).toBeNull();
  expect(screen.queryByText(/Chặng 1 · Chặng 1/)).toBeNull();
  // The panel ids stay index-based, so existing anchors keep working.
  const third = screen.getByRole('button', { name: /^Luyện đề/ });
  expect(third.getAttribute('aria-controls')).toBe('chuong-3');
});

it('signed in with an open order: "Tiếp tục thanh toán" to the order', async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'open_order', open_order_code: 'AV-GIA-01' });
  render(<CoursePage course={OPEN} />);
  const pay = await panel().findByRole('link', { name: 'Tiếp tục thanh toán' });
  expect(pay.getAttribute('href')).toBe('/enroll/AV-GIA-01');
  expect(panel().queryByRole('link', { name: 'Đăng ký khoá này' })).toBeNull();
});

it('learning: "Bạn đang học · còn N ngày", "Vào học", and "Đăng ký lại" with the carry sentence when renewable', async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'enrolled', days_left: 12, can_renew: true });
  render(<CoursePage course={OPEN} />);
  expect(await panel().findByText('Bạn đang học · còn 12 ngày')).toBeTruthy();
  expect(panel().getByRole('link', { name: 'Vào học' }).getAttribute('href')).toBe('/course');
  expect(panel().getByRole('link', { name: 'Đăng ký lại' }).getAttribute('href')).toBe('/courses/khoa-a/enroll');
  expect(panel().getByText(/toàn bộ lượt chưa dùng/)).toBeTruthy();
});

it('expired (days_left 0): "Hết hạn", "Đăng ký lại", and the content_visible_until line from /api/me/courses', async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'enrolled', days_left: 0 });
  mine['learner-a'] = { items: [], content_visible_until: '2027-03-01' };
  render(<CoursePage course={OPEN} />);
  expect(await panel().findByText('Hết hạn')).toBeTruthy();
  expect(panel().getByRole('link', { name: 'Đăng ký lại' })).toBeTruthy();
  expect(await panel().findByText('Bài đã nộp và nhận xét vẫn xem được trong Tiến độ đến 01/03/2027.')).toBeTruthy();
});

it('expired with content_visible_until null: no "still readable" line, no placeholder', async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'expired', days_left: null });
  render(<CoursePage course={OPEN} />);
  expect(await panel().findByText('Hết hạn')).toBeTruthy();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toContain('GET /api/me/courses');
  expect(screen.queryByText(/vẫn xem được trong Tiến độ/)).toBeNull();
  expect(screen.queryByText(/XXX/)).toBeNull();
});

it('expired on a course that no longer takes enrolments: no "Đăng ký lại", the alert instead', async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'expired', days_left: null }, { status: 'closed' });
  render(<CoursePage course={{ ...OPEN, status: 'closed' }} />);
  expect(await panel().findByText('Hết hạn')).toBeTruthy();
  expect(panel().queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  expect(panel().getByRole('button', { name: 'Báo cho tôi khi mở' })).toBeTruthy();
});

it('upcoming course with missing fields: no author, chapters, FAQ, credits or feedback blocks, no "0", alert in the panel', () => {
  render(<CoursePage course={BARE} />);
  expect(panel().getByText('Sắp mở')).toBeTruthy();
  expect(panel().getByText('Học phí công bố khi mở đăng ký')).toBeTruthy();
  expect(panel().getByRole('button', { name: 'Báo cho tôi khi mở' })).toBeTruthy();
  expect(panel().queryByRole('link', { name: 'Đăng ký khoá này' })).toBeNull();
  for (const heading of ['Người soạn và giảng', 'Chương trình', 'Chương trình dự kiến', 'Câu hỏi thường gặp về khoá', 'Lượt chấm AI dùng vào đâu', 'Nhận xét trông thế nào']) {
    expect(screen.queryByRole('heading', { name: heading })).toBeNull();
  }
  expect(screen.queryByText(/XXX|\b0 lượt|\b0 ngày/)).toBeNull();
  // FR-028: no short_title → the bar and breadcrumb use the title.
  expect(screen.getAllByText('Khoá giả C').length).toBeGreaterThan(1);
});

it('FR-025: author block and feedback sample on a Writing/Speaking course; FR-028 short_title in narrow places', () => {
  render(<CoursePage course={OPEN} />);
  expect(screen.getByRole('heading', { name: 'Người soạn và giảng' })).toBeTruthy();
  expect(screen.getByText('Người soạn giả')).toBeTruthy();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Nhận xét trông thế nào' })).toBeTruthy();
  expect(within(screen.getByRole('navigation', { name: 'Đường dẫn' })).getByText('Giả A')).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Khoá giả A');

  cleanup();
  render(<CoursePage course={{ ...OPEN, features: ['reading'] }} />);
  expect(screen.queryByRole('heading', { name: 'Nhận xét trông thế nào' })).toBeNull();
});

it('a preview link that is not a path on this site is plain text (CR #2637)', () => {
  const chapters = (OPEN.chapters ?? []).map((chapter, i) => i ? chapter : {
    ...chapter,
    lessons: chapter.lessons.map((lesson) => lesson.is_preview ? { ...lesson, preview_href: 'javascript:alert(1)' } : lesson),
  });
  render(<CoursePage course={{ ...OPEN, chapters }} />);
  expect(screen.queryByRole('link', { name: 'Bài 1.1' })).toBeNull();
  expect(screen.getByText('Bài 1.1')).toBeTruthy();
  for (const link of screen.getAllByRole('link')) expect(link.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
});

it('FAQ: one answer open at a time', () => {
  const course = { ...OPEN, faq: [{ q: 'Hỏi 1?', a: 'Đáp 1.' }, { q: 'Hỏi 2?', a: 'Đáp 2.' }] };
  render(<CoursePage course={course} />);
  const q1 = screen.getByRole('button', { name: /Hỏi 1\?/ });
  const q2 = screen.getByRole('button', { name: /Hỏi 2\?/ });
  expect(q1.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(q2);
  expect(q2.getAttribute('aria-expanded')).toBe('true');
  expect(q1.getAttribute('aria-expanded')).toBe('false');
});

it('a failed session read keeps the guest view and offers "Thử lại"', async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = Object.assign(new Error('boom'), { status: 503 });
  const view = render(<CoursePage course={OPEN} />);
  expect(await screen.findByText(/Chưa tải được trạng thái khoá học của bạn/)).toBeTruthy();
  expect(panel().getByText('Đang mở đăng ký')).toBeTruthy();

  detail['learner-b'] = viewer(OPEN, { state: 'enrolled', days_left: 3 });
  auth.id = 'learner-b';
  view.rerender(<CoursePage course={OPEN} />);
  expect(await panel().findByText('Bạn đang học · còn 3 ngày')).toBeTruthy();
  expect(screen.queryByText(/Chưa tải được trạng thái/)).toBeNull();
});

it.each(['signed-in', 'signed-out'] as const)('switch to %s hides the previous order in the first commit', async (nextStatus) => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'open_order', open_order_code: 'AV-GIA-A' });
  detail['learner-b'] = viewer(OPEN, { state: 'open_order', open_order_code: 'AV-GIA-B' });
  let releaseB!: () => void;
  detailHolds['learner-b'] = new Promise<void>((resolve) => { releaseB = resolve; });

  function CaptureCommit({ capture }: { capture?: () => void }) {
    useLayoutEffect(() => { capture?.(); }, [capture]);
    return <CoursePage course={OPEN} />;
  }
  const view = render(<CaptureCommit />);
  expect((await panel().findByRole('link', { name: 'Tiếp tục thanh toán' })).getAttribute('href')).toBe('/enroll/AV-GIA-A');
  expect(document.querySelectorAll('a[href="/enroll/AV-GIA-A"]')).toHaveLength(2);

  auth.id = 'learner-b';
  auth.status = nextStatus;
  const capturePublicState = vi.fn(() => {
    expect(screen.queryAllByRole('link', { name: 'Tiếp tục thanh toán' })).toHaveLength(0);
    expect(document.querySelector('a[href="/enroll/AV-GIA-A"]')).toBeNull();
    expect(panel().getByText('Đang mở đăng ký')).toBeTruthy();
  });
  view.rerender(<CaptureCommit capture={capturePublicState} />);
  expect(capturePublicState).toHaveBeenCalledOnce();
  await act(async () => { releaseB(); });

  if (nextStatus === 'signed-in') {
    expect((await panel().findByRole('link', { name: 'Tiếp tục thanh toán' })).getAttribute('href')).toBe('/enroll/AV-GIA-B');
  } else {
    expect(detailRequests.map(([id]) => id)).toEqual(['learner-a']);
  }
});

it("drops a late response with the previous account's order", async () => {
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'open_order', open_order_code: 'AV-GIA-A' });
  detail['learner-b'] = viewer(OPEN, { state: 'enrolled', days_left: 9 });
  let releaseA!: () => void;
  detailHolds['learner-a'] = new Promise<void>((resolve) => { releaseA = resolve; });
  const view = render(<CoursePage course={OPEN} />);
  await waitFor(() => expect(detailRequests.map(([id]) => id)).toContain('learner-a'));

  auth.id = 'learner-b';
  view.rerender(<CoursePage course={OPEN} />);
  expect(await panel().findByText('Bạn đang học · còn 9 ngày')).toBeTruthy();
  await act(async () => { releaseA(); });
  expect(document.querySelector('a[href="/enroll/AV-GIA-A"]')).toBeNull();
  expect(panel().getByText('Bạn đang học · còn 9 ngày')).toBeTruthy();
});

it.each([
  { result: 'expired token', payload: Object.assign(new Error('expired'), { status: 401 }) },
  { result: 'malformed viewer', payload: { ...OPEN, viewer: { state: 'open_order', open_order_code: 'AV-GIA-MALFORMED' } } },
])('$result keeps the public course on the same page', async ({ payload }) => {
  auth.status = 'signed-in';
  detail['learner-a'] = payload;
  render(<CoursePage course={OPEN} />);
  expect(await screen.findByText(/Chưa tải được trạng thái khoá học của bạn/)).toBeTruthy();
  expect(detailRequests).toEqual([['learner-a', { noRedirect: true }]]);
  expect(panel().getByText('Đang mở đăng ký')).toBeTruthy();
  expect(document.querySelector('a[href="/enroll/AV-GIA-MALFORMED"]')).toBeNull();
});

it('the mail unsubscribe strip is mounted on the course page', async () => {
  window.history.replaceState(null, '', '/courses/khoa-a#bo-nhan=not-a-valid-token');
  render(<CoursePage course={OPEN} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(window.location.hash).toBe('');
});

it('D-173 upcoming course + 503 open_alerts_unavailable: omits BottomBar CTA link across fresh-initial rerender and pending retry until recovery', async () => {
  auth.status = 'signed-in';
  const upcoming: CourseDetail = { ...OPEN, status: 'upcoming', expected_open_on: '2027-01-15' };
  detail['learner-a'] = upcoming;
  openAlertsAnswer = Object.assign(new Error('503'), {
    status: 503,
    detail: { error_code: 'open_alerts_unavailable', message: 'table missing' },
  });

  const view = render(<CoursePage course={upcoming} />);
  await screen.findByText('Tính năng nhận báo khi mở chưa dùng được lúc này.');

  const bar = view.container.querySelector('[data-course-bar]') as HTMLElement;
  expect(bar).toBeTruthy();
  await waitFor(() => expect(within(bar).queryByRole('link', { name: 'Báo cho tôi khi mở' })).toBeNull());

  // Re-rendering with a fresh `initial` object for the same slug must keep `alertUnavailable` true.
  view.rerender(<CoursePage course={{ ...upcoming }} />);
  expect(within(bar).queryByRole('link', { name: 'Báo cho tôi khi mở' })).toBeNull();
  expect(screen.getByText('Tính năng nhận báo khi mở chưa dùng được lúc này.')).toBeTruthy();

  let releaseRetry!: () => void;
  openAlertsHold = new Promise<void>((resolve) => { releaseRetry = resolve; });
  openAlertsAnswer = { slugs: [] };
  fireEvent.click(panel().getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(openAlertsGetCount).toBe(2));
  expect(within(bar).queryByRole('link', { name: 'Báo cho tôi khi mở' })).toBeNull();

  openAlertsHold = null;
  await act(async () => { releaseRetry(); });
  expect((await within(bar).findByRole('link', { name: 'Báo cho tôi khi mở' })).getAttribute('href')).toBe('#dang-ky');
});

it('D-286: CoursePage shows "Có câu hỏi trước khi đăng ký?" with first channel (email -> phone -> zalo), ignores reply_hours, hides when empty, and never prints order code', async () => {
  // 1) All three set -> picks email
  const view = render(
    <CoursePage
      course={OPEN}
      contact={{
        email: 'hi@averlearning.com',
        phone: '0901 234 567',
        zalo: 'https://zalo.me/aver',
        reply_hours: '8:00–22:00',
      }}
    />,
  );
  expect(panel().getByText(/Có câu hỏi trước khi đăng ký\? Email:/)).toBeTruthy();
  expect(panel().getByRole('link', { name: 'hi@averlearning.com' }).getAttribute('href')).toBe('mailto:hi@averlearning.com');
  expect(panel().queryByText('0901 234 567')).toBeNull();
  expect(panel().queryByText('https://zalo.me/aver')).toBeNull();

  // 2) Email empty -> picks phone
  view.rerender(
    <CoursePage
      course={OPEN}
      contact={{ email: '', phone: '0901 234 567', zalo: 'https://zalo.me/aver', reply_hours: '8:00–22:00' }}
    />,
  );
  expect(panel().getByText(/Có câu hỏi trước khi đăng ký\? Điện thoại:/)).toBeTruthy();
  expect(panel().getByRole('link', { name: '0901 234 567' }).getAttribute('href')).toBe('tel:0901234567');
  expect(panel().queryByText('https://zalo.me/aver')).toBeNull();

  // 3) Email + phone empty/placeholder -> picks zalo, and even with open_order never prints order code
  auth.status = 'signed-in';
  detail['learner-a'] = viewer(OPEN, { state: 'open_order', open_order_code: 'AVER-7K2QXM' });
  view.rerender(
    <CoursePage
      course={OPEN}
      contact={{ email: null, phone: '0900 XXX XXX', zalo: 'https://zalo.me/aver', reply_hours: '8:00–22:00' }}
    />,
  );
  expect(await panel().findByRole('link', { name: 'Tiếp tục thanh toán' })).toBeTruthy();
  const questionLine = panel().getByText(/Có câu hỏi trước khi đăng ký\? Zalo:/);
  expect(questionLine.textContent).not.toContain('AVER-7K2QXM');
  expect(document.body.textContent).not.toContain('AVER-7K2QXM');
  expect(panel().getByRole('link', { name: 'https://zalo.me/aver' }).getAttribute('href')).toBe('https://zalo.me/aver');

  // 4) Only reply_hours (no channel) -> hidden
  view.rerender(
    <CoursePage
      course={OPEN}
      contact={{ email: null, phone: null, zalo: null, reply_hours: '8:00–22:00' }}
    />,
  );
  expect(panel().queryByText(/Có câu hỏi trước khi đăng ký\?/)).toBeNull();
});

it('D-286: CourseSlugPage degrades cleanly to hidden contact line when getSiteInfo fails', async () => {
  getCourseMock.fn.mockResolvedValue(OPEN);
  siteInfoMock.fn.mockRejectedValueOnce(new Error('site-info unavailable'));

  const failElement = await CourseSlugPage({ params: Promise.resolve({ slug: 'khoa-a' }) });
  render(failElement);
  expect(panel().queryByText(/Có câu hỏi trước khi đăng ký\?/)).toBeNull();
  cleanup();

  siteInfoMock.fn.mockResolvedValueOnce({
    ...emptySiteInfo(),
    contact: { email: null, phone: '0987 654 321', zalo: 'https://zalo.me/aver', reply_hours: null },
  });
  const okElement = await CourseSlugPage({ params: Promise.resolve({ slug: 'khoa-a' }) });
  render(okElement);
  expect(panel().getByText(/Có câu hỏi trước khi đăng ký\? Điện thoại:/)).toBeTruthy();
});
