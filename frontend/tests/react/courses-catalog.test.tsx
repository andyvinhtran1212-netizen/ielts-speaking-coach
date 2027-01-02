// PUBLICSITE-0059 T04 — `/courses` catalogue body (FR-004, 005, 006, 022, 023).
// Fixtures are fake (tests/fixtures/commerce); nothing here calls a backend.
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import * as learnerSections from '@/components/ui/shell/learner-sections';
import { CourseCatalog } from '@/app/(public-commerce)/courses/course-catalog';
import type { CourseItem } from '@/lib/commerce-types';

import oneOpen from '../fixtures/commerce/catalog-one-open.json';
import twoOpen from '../fixtures/commerce/catalog-two-open.json';

const auth = vi.hoisted(() => ({ status: 'signed-out' as 'signed-in' | 'signed-out' | 'initial-loading', id: 'learner-a' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: auth.status === 'signed-in' ? { id: auth.id } : null }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const GUEST = oneOpen.items as unknown as CourseItem[];

function withViewer(items: CourseItem[], states: Record<string, Partial<CourseItem['viewer']>>): CourseItem[] {
  return items.map((item) => (states[item.slug]
    ? { ...item, viewer: { ...item.viewer, ...states[item.slug] } as CourseItem['viewer'] }
    : item));
}

let calls: string[];
let catalogs: Record<string, unknown>;
let holds: Record<string, Promise<void>>;
let lastCatalogOptions: unknown;

beforeEach(() => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  calls = [];
  catalogs = {};
  holds = {};
  lastCatalogOptions = undefined;
  auth.status = 'signed-out';
  auth.id = 'learner-a';
  Object.assign(window, { api: {
    getWith: async (path: string, _headers: unknown, options: unknown) => {
      const who = auth.id;
      calls.push(`GET ${path} as ${who}`);
      if (path === '/api/me/open-alerts') return { slugs: [] };
      lastCatalogOptions = options;
      if (holds[who]) await holds[who];
      const answer = catalogs[who] ?? GUEST;
      if (answer instanceof Error) throw answer;
      return { items: answer };
    },
  } });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

function list() {
  return within(screen.getByRole('list'));
}

function rows() {
  return within(screen.getByRole('list')).getAllByRole('listitem');
}

it('one course open, five upcoming: six rows, a fee only on the open one, no bundle block', () => {
  render(<CourseCatalog initialItems={GUEST} />);
  expect(rows()).toHaveLength(6);
  expect(screen.getByText('1 khoá đang mở đăng ký · 5 khoá sắp mở')).toBeTruthy();

  const [open, ...upcoming] = rows();
  expect(within(open).getByText('Đang mở đăng ký')).toBeTruthy();
  expect(within(open).getByText('1.200.000 đ')).toBeTruthy();
  for (const row of upcoming) {
    expect(within(row).getByText('Sắp mở')).toBeTruthy();
    expect(within(row).queryByText(/\d\.\d{3}\.\d{3} đ/)).toBeNull();
    expect(within(row).getByText('Học phí công bố khi mở đăng ký')).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Báo cho tôi khi mở' })).toBeTruthy();
  }
  expect(within(open).queryByRole('button', { name: 'Báo cho tôi khi mở' })).toBeNull();
  expect(within(upcoming[0]).getByText('Dự kiến mở: 15/01/2027')).toBeTruthy();
  expect(screen.queryByText(/bộ \d+ khoá|mua bộ/i)).toBeNull();
  // FR-004: no zero or placeholder for a missing number.
  expect(within(upcoming[0]).queryByText(/0 lượt chấm AI|XXX/)).toBeNull();
});

it('a guest sends no request and the activation link points to /login (D-104)', () => {
  render(<CourseCatalog initialItems={GUEST} />);
  expect(calls).toEqual([]);
  // D-104: guests go directly to /login without ?next=/activate; login handles activation for unactivated accounts.
  expect(screen.getByRole('link', { name: 'Đăng nhập để nhập mã' }).getAttribute('href')).toBe('/login');
  expect(screen.queryByRole('link', { name: 'Nhập mã' })).toBeNull();
  expect(within(rows()[0]).getByRole('link', { name: 'Khoá giả A' }).getAttribute('href')).toBe('/courses/khoa-a');
});

it('signed in: own states from the session read, one primary "Vào học", "Đăng ký lại" for an expired course', async () => {
  auth.status = 'signed-in';
  catalogs['learner-a'] = withViewer(twoOpen.items as unknown as CourseItem[], {
    'khoa-a': { state: 'enrolled', days_left: 30 },
    'khoa-b': { state: 'enrolled', days_left: 120 },
    'khoa-c': { state: 'expired', days_left: 0, can_renew: true },
  });
  render(<CourseCatalog initialItems={twoOpen.items as unknown as CourseItem[]} />);

  expect(await list().findByText('Bạn đang học · còn 120 ngày')).toBeTruthy();
  expect(list().getByText('Bạn đang học · còn 30 ngày')).toBeTruthy();
  const learn = screen.getAllByRole('link', { name: 'Vào học' });
  expect(learn).toHaveLength(2);
  for (const link of learn) expect(link.getAttribute('href')).toBe('/course');
  expect(learn.filter((a) => /primary/.test(a.className))).toHaveLength(1);
  const [rowA, rowB, rowC] = rows();
  expect(/primary/.test(within(rowB).getByRole('link', { name: 'Vào học' }).className)).toBe(true);
  expect(/primary/.test(within(rowA).getByRole('link', { name: 'Vào học' }).className)).toBe(false);
  expect(within(rowC).getByText('Hết hạn')).toBeTruthy();
  // khoa-c is not taking enrolments: no "Đăng ký lại" that leads nowhere (CR #2623).
  expect(within(rowC).queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  expect(within(rowC).getByRole('link', { name: /Xem khoá/ }).getAttribute('href')).toBe('/courses/khoa-c');
  // D-104 + 1424: /activate is live in the route registry, so signed-in visitors see the activation aside.
  expect(screen.getByRole('complementary', { name: 'Mã kích hoạt' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Nhập mã' }).getAttribute('href')).toBe('/activate');
});

it('a failed session read says so, keeps the general rows, and "Thử lại" reads again', async () => {
  auth.status = 'signed-in';
  catalogs['learner-a'] = Object.assign(new Error('boom'), { status: 503 });
  render(<CourseCatalog initialItems={GUEST} />);
  expect(await screen.findByText(/Chưa tải được trạng thái khoá học của bạn/)).toBeTruthy();
  expect(rows()).toHaveLength(6);
  expect(list().queryByText(/Bạn đang học/)).toBeNull();

  catalogs['learner-a'] = withViewer(GUEST, { 'khoa-a': { state: 'enrolled', days_left: 10 } });
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  expect(await list().findByText('Bạn đang học · còn 10 ngày')).toBeTruthy();
  expect(screen.queryByText(/Chưa tải được trạng thái/)).toBeNull();
});

it.each([
  { result: 'expired token', payload: Object.assign(new Error('expired'), { status: 401 }) },
  { result: 'malformed viewer', payload: [{ ...GUEST[0], viewer: { state: 'enrolled', days_left: 77 } }] },
])('$result after switching accounts keeps the public catalogue without redirecting', async ({ payload }) => {
  auth.status = 'signed-in';
  catalogs['learner-a'] = withViewer(GUEST, { 'khoa-a': { state: 'enrolled', days_left: 30 } });
  catalogs['learner-b'] = payload;
  const view = render(<CourseCatalog initialItems={GUEST} />);
  expect(await list().findByText('Bạn đang học · còn 30 ngày')).toBeTruthy();

  auth.id = 'learner-b';
  view.rerender(<CourseCatalog initialItems={GUEST} />);
  expect(await screen.findByText(/Chưa tải được trạng thái khoá học của bạn/)).toBeTruthy();
  expect(lastCatalogOptions).toEqual({ noRedirect: true });
  expect(screen.queryByText(/Bạn đang học/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Vào học' })).toBeNull();
  expect(rows()).toHaveLength(GUEST.length);
});

it('A → B: an answer for A that arrives after the switch is dropped; sign-out returns to the guest rows', async () => {
  auth.status = 'signed-in';
  let releaseA!: () => void;
  holds['learner-a'] = new Promise<void>((resolve) => { releaseA = resolve; });
  catalogs['learner-a'] = withViewer(GUEST, { 'khoa-a': { state: 'enrolled', days_left: 77 } });
  catalogs['learner-b'] = withViewer(GUEST, { 'khoa-a': { state: 'enrolled', days_left: 5 } });
  const view = render(<CourseCatalog initialItems={GUEST} />);

  await waitFor(() => expect(calls).toContain('GET /api/courses as learner-a'));
  auth.id = 'learner-b';
  view.rerender(<CourseCatalog initialItems={GUEST} />);
  expect(await list().findByText('Bạn đang học · còn 5 ngày')).toBeTruthy();
  await act(async () => { releaseA(); });
  expect(list().queryByText('Bạn đang học · còn 77 ngày')).toBeNull();
  expect(list().getByText('Bạn đang học · còn 5 ngày')).toBeTruthy();

  auth.status = 'signed-out';
  view.rerender(<CourseCatalog initialItems={GUEST} />);
  await waitFor(() => expect(list().queryByText(/Bạn đang học/)).toBeNull());
  expect(within(rows()[0]).getByText('Đang mở đăng ký')).toBeTruthy();
});

it.each(['signed-in', 'signed-out'] as const)('switch to %s starts with the public catalogue in the first commit', async (nextStatus) => {
  auth.status = 'signed-in';
  catalogs['learner-a'] = withViewer(GUEST, { 'khoa-a': { state: 'enrolled', days_left: 77 } });
  catalogs['learner-b'] = withViewer(GUEST, { 'khoa-a': { state: 'enrolled', days_left: 5 } });
  let releaseB!: () => void;
  holds['learner-b'] = new Promise<void>((resolve) => { releaseB = resolve; });

  function CaptureCommit({ capture }: { capture?: () => void }) {
    // Inspect the committed page before the catalogue's passive effect runs.
    useLayoutEffect(() => { capture?.(); }, [capture]);
    return <CourseCatalog initialItems={GUEST} />;
  }
  const view = render(<CaptureCommit />);
  expect(await list().findByText('Bạn đang học · còn 77 ngày')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Vào học' })).toBeTruthy();

  auth.id = 'learner-b';
  auth.status = nextStatus;
  const capturePublicState = vi.fn(() => {
    expect(screen.queryByText('Bạn đang học · còn 77 ngày')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Vào học' })).toBeNull();
    expect(within(rows()[0]).getByText('Đang mở đăng ký')).toBeTruthy();
  });
  view.rerender(<CaptureCommit capture={capturePublicState} />);
  expect(capturePublicState).toHaveBeenCalledOnce();

  await act(async () => { releaseB(); });
  if (nextStatus === 'signed-in') {
    expect(await list().findByText('Bạn đang học · còn 5 ngày')).toBeTruthy();
  } else {
    expect(calls).not.toContain('GET /api/courses as learner-b');
  }
});

it('compare table: a row nobody has is left out, a missing cell reads "Chưa công bố"', () => {
  render(<CourseCatalog initialItems={GUEST} />);
  const table = screen.getByRole('table');
  expect(within(table).queryByText('Số bài học')).toBeNull();
  expect(within(table).getByText('Giả A')).toBeTruthy();
  expect(within(table).getAllByText('Chưa công bố').length).toBeGreaterThan(0);
  expect(within(table).queryByText(/^0/)).toBeNull();
  // FR-023: the upcoming columns of the fee and trial rows.
  const fee = within(table).getByText('Học phí').closest('tr') as HTMLElement;
  expect(within(fee).getByText('1.200.000 đ')).toBeTruthy();
  expect(within(fee).getAllByText('Công bố khi mở đăng ký')).toHaveLength(5);
  const trial = within(table).getByText('Bài học thử').closest('tr') as HTMLElement;
  expect(within(trial).getAllByText('Khi mở đăng ký')).toHaveLength(5);
});

// COURSES-LEVEL-TARGET-LABEL-1 (D-336): the level_to row reads "Mục tiêu";
// the level_from row keeps "Trình độ đầu vào".
it('compare table labels the level_to row "Mục tiêu" and keeps "Trình độ đầu vào"', () => {
  const items = [{ ...GUEST[0], level_from: '4.0', level_to: '5.5' }, ...GUEST.slice(1)];
  render(<CourseCatalog initialItems={items} />);
  const table = screen.getByRole('table');
  const headers = within(table).getAllByRole('rowheader').map((th) => th.textContent);
  expect(headers).toContain('Trình độ đầu vào');
  expect(headers).toContain('Mục tiêu');
  expect(document.body.textContent).not.toContain('Trình độ đầu ra');
  const target = within(table).getByRole('rowheader', { name: 'Mục tiêu' }).closest('tr') as HTMLElement;
  expect(within(target).getByText('5.5')).toBeTruthy();
});

// D-100: CourseChooser now maps known slugs via NEED_LABELS first (instead of
// always using item.summary), falls back to item.summary on unknown slugs,
// omits items lacking both, and displays levelText() + summary in suggestions.
it('chooser: maps NEED_LABELS by slug, falls back to summary on unknown slugs, shows levelText + summary, and sends no requests', () => {
  const items: CourseItem[] = [
    { ...GUEST[0], slug: 'ngu-phap-nen-tang', title: 'Ngữ pháp nền tảng', summary: 'Mô tả đầy đủ ngữ pháp.', level_from: '4.0', level_to: '5.5' },
    { ...GUEST[1], slug: 'reading-for-ielts', title: 'Reading for IELTS', summary: 'Mô tả đầy đủ Reading.', level_from: '5.5', level_to: '7.0' },
    { ...GUEST[2], slug: 'khoa-la', title: 'Khoá lạ có mô tả', summary: 'Lùi về summary khoá lạ', level_from: '5.0', level_to: null },
    { ...GUEST[3], slug: 'khoa-khong-mo-ta', title: 'Khoá thiếu mô tả', summary: null },
  ];
  render(<CourseCatalog initialItems={items} />);
  const radios = screen.getAllByRole('radio');
  expect(radios).toHaveLength(3);
  expect(screen.getByRole('radio', { name: 'Hổng ngữ pháp, viết câu hay sai' })).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'Đọc IELTS không kịp giờ' })).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'Lùi về summary khoá lạ' })).toBeTruthy();
  expect(screen.queryByRole('radio', { name: 'Khoá thiếu mô tả' })).toBeNull();

  const suggestion = screen.getByText('Gợi ý cho bạn').parentElement as HTMLElement;
  expect(within(suggestion).getByText('Ngữ pháp nền tảng')).toBeTruthy();
  expect(within(suggestion).getByText('Trình độ 4.0 → 5.5')).toBeTruthy();
  expect(within(suggestion).getByText('Mô tả đầy đủ ngữ pháp.')).toBeTruthy();

  fireEvent.click(screen.getByRole('radio', { name: 'Đọc IELTS không kịp giờ' }));
  expect(within(suggestion).getByText('Reading for IELTS')).toBeTruthy();
  expect(within(suggestion).getByText('Trình độ 5.5 → 7.0')).toBeTruthy();
  expect(within(suggestion).getByText('Mô tả đầy đủ Reading.')).toBeTruthy();
  expect(within(suggestion).getByText(/Khoá này sắp mở/)).toBeTruthy();

  fireEvent.click(screen.getByRole('radio', { name: 'Lùi về summary khoá lạ' }));
  expect(within(suggestion).getByText('Khoá lạ có mô tả')).toBeTruthy();
  expect(within(suggestion).getByText('Trình độ 5.0')).toBeTruthy();
  expect(calls).toEqual([]);
});

it('chooser: hides the section when fewer than 2 items have a need label or summary', () => {
  const items: CourseItem[] = [
    { ...GUEST[0], slug: 'writing-for-ielts', summary: null },
    { ...GUEST[1], slug: 'khoa-thieu-mo-ta', summary: '   ' },
    { ...GUEST[2], slug: 'khoa-null', summary: null },
  ];
  render(<CourseCatalog initialItems={items} />);
  expect(screen.queryByText('Chưa biết bắt đầu từ khoá nào?')).toBeNull();
  expect(screen.queryByText('Gợi ý cho bạn')).toBeNull();
  expect(calls).toEqual([]);
});

it.each([
  [['upcoming', 'upcoming'], true, '2 khoá sắp mở'],
  [['open', 'open'], true, '2 khoá đang mở đăng ký'],
  [['open', 'closed'], true, '1 khoá đang mở đăng ký · 1 khoá tạm đóng đăng ký'],
  [['closed'], true, '1 khoá tạm đóng đăng ký'],
  [['open', 'upcoming'], false, '1 khoá tạm dừng nhận đơn · 1 khoá sắp mở'],
  [['upcoming', 'upcoming'], false, '2 khoá sắp mở'],
])('the count line leaves out a part that is 0: %j, orders open %s', (statuses, ordersOpen, line) => {
  const items = statuses.map((status, i) => ({ ...GUEST[i], status })) as CourseItem[];
  render(<CourseCatalog initialItems={items} ordersOpen={ordersOpen} />);
  expect(screen.getByRole('heading', { name: 'Danh sách khoá' }).nextElementSibling?.textContent).toBe(line);
});

it('a closed course reads "Tạm đóng đăng ký", is counted apart and never called "sắp mở"', () => {
  // Andy 23/11 ("duyệt 0059: khoá closed hiện Tạm đóng đăng ký").
  const items = GUEST.map((item, i) => (i === 1
    ? { ...item, status: 'closed', expected_open_on: null, summary: 'Mô tả giả 2' }
    : { ...item, summary: `Mô tả giả ${i + 1}` })) as CourseItem[];
  render(<CourseCatalog initialItems={items} />);
  expect(screen.getByText('1 khoá đang mở đăng ký · 4 khoá sắp mở · 1 khoá tạm đóng đăng ký')).toBeTruthy();
  const closed = rows()[1];
  expect(within(closed).getByText('Tạm đóng đăng ký')).toBeTruthy();
  expect(within(closed).queryByText('Sắp mở')).toBeNull();
  expect(within(closed).queryByText(/\d\.\d{3}\.\d{3} đ/)).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Mô tả giả 2' }));
  const suggestion = screen.getByText('Gợi ý cho bạn').parentElement as HTMLElement;
  expect(within(suggestion).getByText(/Khoá này đang tạm đóng đăng ký/)).toBeTruthy();
  expect(within(suggestion).queryByText(/sắp mở/)).toBeNull();
});

it('build flag off: course links are not rendered as /courses targets', () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '0');
  render(<CourseCatalog initialItems={GUEST} />);
  expect(screen.queryAllByRole('link').some((a) => (a.getAttribute('href') ?? '').startsWith('/courses'))).toBe(false);
});

it('FR-029: the page is a real 404 while the build flag is off', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '0');
  vi.doMock('server-only', () => ({}));
  vi.doMock('@/lib/commerce-api', () => ({ getCatalog: async () => ({ items: GUEST }) }));
  const { default: CoursesPage } = await import('@/app/(public-commerce)/courses/page');
  expect(() => CoursesPage()).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  expect(() => CoursesPage()).not.toThrow();
});

it('an expired course that is open again offers "Đăng ký lại" to its page', async () => {
  auth.status = 'signed-in';
  catalogs['learner-a'] = withViewer(GUEST, { 'khoa-a': { state: 'expired', days_left: 0, can_renew: true } });
  render(<CourseCatalog initialItems={GUEST} />);
  const row = rows()[0];
  expect(await within(row).findByText('Hết hạn')).toBeTruthy();
  expect(within(row).getByRole('link', { name: 'Đăng ký lại' }).getAttribute('href')).toBe('/courses/khoa-a');
});

it('empty catalog offers live Library and Help next steps instead of a dead end (K-D52-S058)', async () => {
  render(<CourseCatalog initialItems={[]} />);
  expect(screen.getByText('Chưa có khoá học nào được công bố.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đọc Thư viện' }).getAttribute('href')).toBe('/library');
  expect(screen.getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');

  cleanup();
  auth.status = 'signed-in';
  catalogs['learner-a'] = [];
  render(<CourseCatalog initialItems={GUEST} />);
  expect(await screen.findByText('Chưa có khoá học nào được công bố.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đọc Thư viện' }).getAttribute('href')).toBe('/library');
  expect(screen.getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');
});

it('D-104: shows "Đăng nhập để nhập mã" -> /login for guests, hides aside when /activate is not live, and links /activate when live', async () => {
  // 1) Guest -> /login with "Đăng nhập để nhập mã"
  auth.status = 'signed-out';
  const guestView = render(<CourseCatalog initialItems={GUEST} />);
  const guestAside = screen.getByRole('complementary', { name: 'Mã kích hoạt' });
  expect(within(guestAside).getByRole('link', { name: 'Đăng nhập để nhập mã' }).getAttribute('href')).toBe('/login');
  guestView.unmount();

  // 2) Signed-in + /activate not live -> aside is hidden
  const originalLiveHref = learnerSections.liveHref;
  const hideSpy = vi.spyOn(learnerSections, 'liveHref').mockImplementation((input) => (
    input.href === '/activate' ? null : originalLiveHref(input)
  ));
  auth.status = 'signed-in';
  const hiddenView = render(<CourseCatalog initialItems={GUEST} />);
  await list().findAllByRole('listitem');
  expect(screen.queryByRole('complementary', { name: 'Mã kích hoạt' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Nhập mã' })).toBeNull();
  hiddenView.unmount();
  hideSpy.mockRestore();

  // 3) Signed-in + /activate live -> aside renders "Nhập mã" -> /activate
  render(<CourseCatalog initialItems={GUEST} />);
  const liveAside = await screen.findByRole('complementary', { name: 'Mã kích hoạt' });
  expect(within(liveAside).getByRole('link', { name: 'Nhập mã' }).getAttribute('href')).toBe('/activate');
});
